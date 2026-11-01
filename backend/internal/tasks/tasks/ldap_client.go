package tasks

// Pure Go minimal LDAP client using only standard library.
// Implements: Connect, Bind (simple auth), Search, Unbind.
// Sufficient for org sync (pull users + groups from LDAP/AD).

import (
	"crypto/tls"
	"encoding/asn1"
	"errors"
	"fmt"
	"io"
	"net"
	"time"
)

// ============================================================================
// LDAP protocol constants
// ============================================================================

const (
	ldapVersion3 = 3

	// Application class tag numbers (BER)
	tagBindRequest       = 0
	tagBindResponse      = 1
	tagUnbindRequest     = 2
	tagSearchRequest     = 3
	tagSearchResultEntry = 4
	tagSearchResultDone  = 5

	// Search scope
	scopeBaseObject = 0
	scopeOneLevel   = 1
	scopeSubtree    = 2

	// Filter types (context class)
	filterAnd        = 0 // [0]
	filterOr         = 1 // [1]
	filterNot        = 2 // [2]
	filterEquality   = 3 // [3]
	filterPresent    = 4 // [4] (deprecated, but some servers use)
	filterSubstrings = 4
	filterGe         = 5
	filterLe         = 6

	// Dereference aliases
	derefNever       = 0
	derefInSearching = 1
	derefFindingBase = 2
	derefAlways      = 3
)

// LDAPEntryAttribute holds a single attribute from a search result entry.
type LDAPEntryAttribute struct {
	Name   string
	Values []string
}

// LDAPEntry represents a complete search result entry.
type LDAPEntry struct {
	DN         string
	Attributes []LDAPEntryAttribute
}

// LDAP 网络防护常量:
//   - ldapReadTimeout: 每条消息读取的空闲超时,服务端无响应时避免永久阻塞;
//   - ldapMaxMessageSize: 单条 LDAP 消息长度上限(8MB),防御恶意/异常长度声明。
const (
	ldapReadTimeout    = 30 * time.Second
	ldapMaxMessageSize = 8 << 20
)

// ldapClient is a minimal LDAP client supporting Bind and Search.
type ldapClient struct {
	conn      net.Conn
	nextMsgID int // 消息 ID 自增计数器(修复 Bind/PullUsers 多次 Search 复用同一 msgID)
}

// ldapConnect connects to the LDAP server (plain or TLS).
func ldapConnect(url string, useTLS bool, timeout time.Duration) (*ldapClient, error) {
	d := net.Dialer{Timeout: timeout}
	if useTLS {
		conn, err := tls.DialWithDialer(&d, "tcp", url, &tls.Config{
			MinVersion: tls.VersionTLS12,
		})
		if err != nil {
			return nil, fmt.Errorf("ldap: TLS dial %s: %w", url, err)
		}
		return &ldapClient{conn: conn}, nil
	}
	conn, err := d.Dial("tcp", url)
	if err != nil {
		return nil, fmt.Errorf("ldap: dial %s: %w", url, err)
	}
	return &ldapClient{conn: conn}, nil
}

// Close sends UnbindRequest and closes the connection.
func (c *ldapClient) Close() {
	// Send UnbindRequest (APPLICATION [2] PRIMITIVE, empty value)
	msg := c.encodeMessage(c.nextMsgID+1, []byte{0x42, 0x00}) // tag=APP[2] PRIMITIVE, len=0
	_, _ = c.conn.Write(msg)
	_ = c.conn.Close()
}

// newMessageID 返回下一个自增的消息 ID(LDAPMessage messageID)。
// 每次 Bind/Search 使用独立 ID,修复同一连接上多次请求复用同一 msgID 的问题。
func (c *ldapClient) newMessageID() int {
	c.nextMsgID++
	return c.nextMsgID
}

// Bind performs simple authentication.
func (c *ldapClient) Bind(bindDN, password string) error {
	// BindRequest ::= APPLICATION[0] CONSTRUCTED SEQUENCE {
	//   version INTEGER,
	//   name LDAPDN (OCTET STRING),
	//   authentication [0] PRIMITIVE OCTET STRING (simple)
	// }

	// Encode version (INTEGER 3)
	versionDER, _ := asn1.Marshal(ldapVersion3)

	// Encode name (OCTET STRING)
	nameDER, _ := asn1.Marshal(bindDN)

	// Encode authentication (context [0] PRIMITIVE = 0x80)
	authBytes := append([]byte{0x80, byte(len(password))}, []byte(password)...)

	// Combine inner content
	inner := append(append(versionDER, nameDER...), authBytes...)

	// Wrap in APPLICATION[0] CONSTRUCTED
	bindReq := c.wrapApplication(tagBindRequest, inner, true)

	// Wrap in LDAPMessage
	msgID, _ := asn1.Marshal(c.newMessageID())
	msgContent := append(msgID, bindReq...)
	message := c.encodeSequence(msgContent)

	if _, err := c.conn.Write(message); err != nil {
		return fmt.Errorf("ldap: bind write: %w", err)
	}

	// Read response
	resp, err := c.readMessage()
	if err != nil {
		return fmt.Errorf("ldap: bind read: %w", err)
	}

	// Parse BindResponse (APPLICATION[1])
	resultCode, diagnostic, err := c.parseLdapResult(resp, tagBindResponse)
	if err != nil {
		return fmt.Errorf("ldap: parse bind response: %w", err)
	}
	if resultCode != 0 {
		return fmt.Errorf("ldap: bind failed: code=%d, msg=%s", resultCode, diagnostic)
	}

	return nil
}

// Search performs an LDAP search and returns all matching entries.
func (c *ldapClient) Search(baseDN, filter string, scope int, attributes []string, sizeLimit int) ([]LDAPEntry, error) {
	// Build SearchRequest
	searchReq, err := c.encodeSearchRequest(baseDN, filter, scope, attributes, sizeLimit)
	if err != nil {
		return nil, fmt.Errorf("ldap: encode search: %w", err)
	}

	// Wrap in LDAPMessage
	msgIDDer, _ := asn1.Marshal(c.newMessageID())
	msgContent := append(msgIDDer, searchReq...)
	message := c.encodeSequence(msgContent)

	if _, err := c.conn.Write(message); err != nil {
		return nil, fmt.Errorf("ldap: search write: %w", err)
	}

	// Read responses until SearchResultDone
	var entries []LDAPEntry
	for {
		resp, err := c.readMessage()
		if err != nil {
			return nil, fmt.Errorf("ldap: search read: %w", err)
		}

		entry, done, resultCode, err := c.parseSearchResponse(resp)
		if err != nil {
			return nil, fmt.Errorf("ldap: parse search response: %w", err)
		}
		if done {
			if resultCode != 0 {
				return entries, fmt.Errorf("ldap: search failed: code=%d", resultCode)
			}
			break
		}
		if entry != nil {
			entries = append(entries, *entry)
		}
	}

	return entries, nil
}

// ============================================================================
// BER encoding helpers
// ============================================================================

// encodeSequence wraps content in a UNIVERSAL SEQUENCE (0x30).
func (c *ldapClient) encodeSequence(content []byte) []byte {
	return c.encodeTag(0x30, content)
}

// wrapApplication wraps content in an APPLICATION tag.
func (c *ldapClient) wrapApplication(tag int, content []byte, constructed bool) []byte {
	firstByte := byte(0x40 | tag) // APPLICATION class
	if constructed {
		firstByte |= 0x20
	}
	return c.encodeTag(firstByte, content)
}

// encodeTag encodes a TLV (Tag-Length-Value) element.
func (c *ldapClient) encodeTag(tag byte, content []byte) []byte {
	length := len(content)
	if length < 128 {
		return append([]byte{tag, byte(length)}, content...)
	}
	// Long form length
	var lenBytes []byte
	for length > 0 {
		lenBytes = append([]byte{byte(length & 0xFF)}, lenBytes...)
		length >>= 8
	}
	header := []byte{tag, 0x80 | byte(len(lenBytes))}
	return append(append(header, lenBytes...), content...)
}

// encodeMessage wraps a protocolOp in a minimal LDAPMessage with the given messageID.
func (c *ldapClient) encodeMessage(msgID int, protocolOp []byte) []byte {
	msgIDDer, _ := asn1.Marshal(msgID)
	content := append(msgIDDer, protocolOp...)
	return c.encodeSequence(content)
}

// encodeSearchRequest builds a SearchRequest protocol operation.
func (c *ldapClient) encodeSearchRequest(baseDN, filter string, scope int, attributes []string, sizeLimit int) ([]byte, error) {
	// baseObject (OCTET STRING)
	baseDER, _ := asn1.Marshal(baseDN)

	// scope (ENUMERATED)
	scopeDER, err := c.encodeEnumerated(scope)
	if err != nil {
		return nil, err
	}

	// derefAliases (ENUMERATED = 0, never)
	derefDER, err := c.encodeEnumerated(derefNever)
	if err != nil {
		return nil, err
	}

	// sizeLimit (INTEGER)
	sizeLimitDER, _ := asn1.Marshal(sizeLimit)

	// timeLimit (INTEGER = 0, no limit)
	timeLimitDER, _ := asn1.Marshal(0)

	// typesOnly (BOOLEAN = false)
	typesOnlyDER, _ := asn1.Marshal(false)

	// filter
	filterDER, err := c.encodeFilter(filter)
	if err != nil {
		return nil, fmt.Errorf("encode filter: %w", err)
	}

	// attributes (SEQUENCE OF OCTET STRING)
	var attrsContent []byte
	for _, attr := range attributes {
		attrDER, _ := asn1.Marshal(attr)
		attrsContent = append(attrsContent, attrDER...)
	}
	attrsDER := c.encodeSequence(attrsContent)

	// Combine all
	inner := append(append(append(append(append(append(append(baseDER, scopeDER...), derefDER...), sizeLimitDER...), timeLimitDER...), typesOnlyDER...), filterDER...), attrsDER...)

	// Wrap in APPLICATION[3] CONSTRUCTED
	searchReq := c.wrapApplication(tagSearchRequest, inner, true)

	return searchReq, nil
}

// encodeEnumerated encodes an integer as ASN.1 ENUMERATED.
func (c *ldapClient) encodeEnumerated(val int) ([]byte, error) {
	// ENUMERATED has the same encoding as INTEGER but with tag 0x0A
	intDER, err := asn1.Marshal(val)
	if err != nil {
		return nil, err
	}
	// Replace UNIVERSAL INTEGER tag (0x02) with ENUMERATED (0x0A)
	if len(intDER) > 0 && intDER[0] == 0x02 {
		intDER[0] = 0x0A
	}
	return intDER, nil
}

// encodeFilter encodes an LDAP filter string into BER.
// Supports: (attr=value), (&(...)(...)), (|(...)(...)), (!(...))
func (c *ldapClient) encodeFilter(filter string) ([]byte, error) {
	if len(filter) < 2 || filter[0] != '(' || filter[len(filter)-1] != ')' {
		return nil, fmt.Errorf("invalid filter: must be parenthesized")
	}
	inner := filter[1 : len(filter)-1]

	if len(inner) == 0 {
		return nil, fmt.Errorf("empty filter")
	}

	switch inner[0] {
	case '&':
		// AND filter: (&(filter1)(filter2)...)
		subFilters, err := c.splitFilters(inner[1:])
		if err != nil {
			return nil, err
		}
		var content []byte
		for _, sf := range subFilters {
			der, err := c.encodeFilter(sf)
			if err != nil {
				return nil, err
			}
			content = append(content, der...)
		}
		return c.encodeTag(0xA0, content), nil // [0] CONSTRUCTED

	case '|':
		// OR filter: (|(filter1)(filter2)...)
		subFilters, err := c.splitFilters(inner[1:])
		if err != nil {
			return nil, err
		}
		var content []byte
		for _, sf := range subFilters {
			der, err := c.encodeFilter(sf)
			if err != nil {
				return nil, err
			}
			content = append(content, der...)
		}
		return c.encodeTag(0xA1, content), nil // [1] CONSTRUCTED

	case '!':
		// NOT filter: (!(filter))
		der, err := c.encodeFilter(inner[1:])
		if err != nil {
			return nil, err
		}
		return c.encodeTag(0xA2, der), nil // [2] CONSTRUCTED

	default:
		// Equality filter: (attr=value)
		eqIdx := -1
		for i := 0; i < len(inner); i++ {
			if inner[i] == '=' {
				eqIdx = i
				break
			}
		}
		if eqIdx < 0 {
			return nil, fmt.Errorf("invalid filter: no '=' found in '%s'", inner)
		}
		attr := inner[:eqIdx]
		value := inner[eqIdx+1:]

		// Check for presence filter: (attr=*)
		if value == "*" {
			// Present filter: [4] PRIMITIVE
			return c.encodeTag(0x87, []byte(attr)), nil // Actually, present filter is context [4] with attr as octet string
		}

		attrDER, _ := asn1.Marshal(attr)
		valDER, _ := asn1.Marshal(value)
		content := append(attrDER, valDER...)
		return c.encodeTag(0xA3, content), nil // [3] CONSTRUCTED (equalityMatch)
	}
}

// splitFilters splits a concatenation of parenthesized filters.
// e.g. "(uid=john)(objectClass=person)" → ["(uid=john)", "(objectClass=person)"]
func (c *ldapClient) splitFilters(s string) ([]string, error) {
	var filters []string
	depth := 0
	start := 0
	for i := 0; i < len(s); i++ {
		switch s[i] {
		case '(':
			if depth == 0 {
				start = i
			}
			depth++
		case ')':
			depth--
			if depth == 0 {
				filters = append(filters, s[start:i+1])
			}
		}
	}
	if depth != 0 {
		return nil, fmt.Errorf("unbalanced parentheses in filter")
	}
	return filters, nil
}

// ============================================================================
// BER decoding helpers
// ============================================================================

// readMessage reads a complete LDAPMessage from the connection.
// 每次读取前设置 30s 空闲读超时,服务端长时间无响应时返回错误而非永久阻塞。
func (c *ldapClient) readMessage() ([]byte, error) {
	_ = c.conn.SetReadDeadline(time.Now().Add(ldapReadTimeout))

	// Read tag byte
	tagBuf := make([]byte, 1)
	if _, err := io.ReadFull(c.conn, tagBuf); err != nil {
		return nil, fmt.Errorf("read tag: %w", err)
	}

	// Read length
	length, err := c.readLength()
	if err != nil {
		return nil, fmt.Errorf("read length: %w", err)
	}

	// Read value
	value := make([]byte, length)
	if _, err := io.ReadFull(c.conn, value); err != nil {
		return nil, fmt.Errorf("read value: %w", err)
	}

	// Return full message (tag + length + value)
	return append(append(tagBuf, c.encodeLength(length)...), value...), nil
}

// readLength reads a BER length from the connection.
// 长度超过 ldapMaxMessageSize(8MB) 时拒绝,防御异常/恶意长度声明导致内存耗尽。
func (c *ldapClient) readLength() (int, error) {
	lenBuf := make([]byte, 1)
	if _, err := io.ReadFull(c.conn, lenBuf); err != nil {
		return 0, err
	}

	if lenBuf[0] < 0x80 {
		return int(lenBuf[0]), nil
	}

	numBytes := int(lenBuf[0] & 0x7F)
	if numBytes == 0 {
		return 0, errors.New("indefinite length not supported")
	}

	lenBytes := make([]byte, numBytes)
	if _, err := io.ReadFull(c.conn, lenBytes); err != nil {
		return 0, err
	}

	length := 0
	for _, b := range lenBytes {
		length = (length << 8) | int(b)
	}
	if length > ldapMaxMessageSize {
		return 0, fmt.Errorf("ldap: message too large: %d bytes (max %d)", length, ldapMaxMessageSize)
	}
	return length, nil
}

// encodeLength encodes a BER length.
func (c *ldapClient) encodeLength(length int) []byte {
	if length < 128 {
		return []byte{byte(length)}
	}
	var bytes []byte
	for length > 0 {
		bytes = append([]byte{byte(length & 0xFF)}, bytes...)
		length >>= 8
	}
	return append([]byte{0x80 | byte(len(bytes))}, bytes...)
}

// parseLdapResult parses a BindResponse or SearchResultDone.
// Returns (resultCode, diagnosticMessage, error).
func (c *ldapClient) parseLdapResult(msg []byte, expectedAppTag int) (int, string, error) {
	// LDAPMessage ::= SEQUENCE { messageID, protocolOp }
	// We need to find the protocolOp (APPLICATION tag) inside.

	// Skip the outer SEQUENCE tag + length
	pos := 0
	_, content, err := c.parseTLV(msg, &pos)
	if err != nil {
		return 0, "", err
	}

	// Skip messageID (INTEGER)
	pos2 := 0
	_, _, err = c.parseTLV(content, &pos2)
	if err != nil {
		return 0, "", err
	}

	// Now we should have the protocolOp
	if pos2 >= len(content) {
		return 0, "", errors.New("no protocolOp in response")
	}

	// Check application tag
	appTag := content[pos2] & 0x1F
	if int(appTag) != expectedAppTag {
		return 0, "", fmt.Errorf("unexpected application tag: got %d, want %d", appTag, expectedAppTag)
	}

	// Parse the protocolOp content
	_, opContent, err := c.parseTLV(content, &pos2)
	if err != nil {
		return 0, "", err
	}

	// Parse resultCode (ENUMERATED), matchedDN (OCTET STRING), diagnosticMessage (OCTET STRING)
	pos3 := 0
	// resultCode
	_, rcContent, err := c.parseTLV(opContent, &pos3)
	if err != nil {
		return 0, "", err
	}
	resultCode := 0
	for _, b := range rcContent {
		resultCode = (resultCode << 8) | int(b)
	}

	// matchedDN
	if pos3 < len(opContent) {
		_, _, err = c.parseTLV(opContent, &pos3)
		if err != nil {
			return resultCode, "", nil
		}
	}

	// diagnosticMessage
	diagnostic := ""
	if pos3 < len(opContent) {
		_, diagContent, err := c.parseTLV(opContent, &pos3)
		if err == nil {
			diagnostic = string(diagContent)
		}
	}

	return resultCode, diagnostic, nil
}

// parseSearchResponse parses either a SearchResultEntry or SearchResultDone.
// Returns (entry, done, resultCode, error).
func (c *ldapClient) parseSearchResponse(msg []byte) (*LDAPEntry, bool, int, error) {
	// Skip outer SEQUENCE
	pos := 0
	_, content, err := c.parseTLV(msg, &pos)
	if err != nil {
		return nil, false, 0, err
	}

	// Skip messageID
	pos2 := 0
	_, _, err = c.parseTLV(content, &pos2)
	if err != nil {
		return nil, false, 0, err
	}

	if pos2 >= len(content) {
		return nil, false, 0, errors.New("no protocolOp")
	}

	appTag := content[pos2] & 0x1F

	switch int(appTag) {
	case tagSearchResultEntry:
		// SearchResultEntry
		_, entryContent, err := c.parseTLV(content, &pos2)
		if err != nil {
			return nil, false, 0, err
		}
		entry, err := c.parseEntry(entryContent)
		return entry, false, 0, err

	case tagSearchResultDone:
		// SearchResultDone
		_, opContent, err := c.parseTLV(content, &pos2)
		if err != nil {
			return nil, true, 0, err
		}
		// Parse resultCode
		pos3 := 0
		_, rcContent, err := c.parseTLV(opContent, &pos3)
		if err != nil {
			return nil, true, 0, nil
		}
		resultCode := 0
		for _, b := range rcContent {
			resultCode = (resultCode << 8) | int(b)
		}
		return nil, true, resultCode, nil

	default:
		return nil, false, 0, fmt.Errorf("unexpected response tag: %d", appTag)
	}
}

// parseEntry parses a SearchResultEntry's content into an LDAPEntry.
func (c *ldapClient) parseEntry(content []byte) (*LDAPEntry, error) {
	pos := 0

	// objectName (LDAPDN - OCTET STRING)
	_, dnBytes, err := c.parseTLV(content, &pos)
	if err != nil {
		return nil, err
	}
	entry := &LDAPEntry{DN: string(dnBytes)}

	// attributes (SEQUENCE OF SEQUENCE)
	if pos >= len(content) {
		return entry, nil
	}
	_, attrsContent, err := c.parseTLV(content, &pos)
	if err != nil {
		return entry, nil
	}

	// Parse each attribute: SEQUENCE { type OCTET STRING, vals SET OF OCTET STRING }
	attrPos := 0
	for attrPos < len(attrsContent) {
		_, attrSeq, err := c.parseTLV(attrsContent, &attrPos)
		if err != nil {
			break
		}

		seqPos := 0
		// attribute type
		_, typeBytes, err := c.parseTLV(attrSeq, &seqPos)
		if err != nil {
			continue
		}
		attrName := string(typeBytes)

		// values (SET OF OCTET STRING)
		var values []string
		if seqPos < len(attrSeq) {
			_, setBytes, err := c.parseTLV(attrSeq, &seqPos)
			if err == nil {
				setPos := 0
				for setPos < len(setBytes) {
					_, valBytes, err := c.parseTLV(setBytes, &setPos)
					if err != nil {
						break
					}
					values = append(values, string(valBytes))
				}
			}
		}

		entry.Attributes = append(entry.Attributes, LDAPEntryAttribute{
			Name:   attrName,
			Values: values,
		})
	}

	return entry, nil
}

// parseTLV parses a Tag-Length-Value element at the given position.
// Returns (tag, value, error) and advances pos past the element.
func (c *ldapClient) parseTLV(data []byte, pos *int) (byte, []byte, error) {
	if *pos >= len(data) {
		return 0, nil, errors.New("unexpected end of data")
	}

	tag := data[*pos]
	*pos++

	if *pos >= len(data) {
		return tag, nil, errors.New("unexpected end of data after tag")
	}

	// Parse length
	length := int(data[*pos])
	*pos++

	if length&0x80 != 0 {
		// Long form
		numBytes := length & 0x7F
		if numBytes == 0 {
			return tag, nil, errors.New("indefinite length not supported")
		}
		length = 0
		for i := 0; i < numBytes; i++ {
			if *pos >= len(data) {
				return tag, nil, errors.New("unexpected end of data in length")
			}
			length = (length << 8) | int(data[*pos])
			*pos++
		}
	}

	if *pos+length > len(data) {
		return tag, nil, errors.New("value exceeds available data")
	}

	value := data[*pos : *pos+length]
	*pos += length

	return tag, value, nil
}
