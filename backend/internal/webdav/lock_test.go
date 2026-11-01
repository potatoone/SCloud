package webdav

import (
	"testing"
	"time"
)

// ============================================================================
// effectiveTTL — min(请求, 服务端上限)
// ============================================================================

func TestEffectiveTTL(t *testing.T) {
	ls := &RedisLockSystem{maxTTL: 30 * time.Minute}
	cases := []struct {
		in   time.Duration
		want time.Duration
	}{
		{10 * time.Minute, 10 * time.Minute},     // 短于上限:采用请求值
		{30 * time.Minute, 30 * time.Minute},     // 恰好等于上限
		{1 * time.Hour, 30 * time.Minute},        // 超过上限:截断到上限
		{-1 * time.Nanosecond, 30 * time.Minute}, // 无限(-1ns):使用上限
		{0, 30 * time.Minute},                    // 未指定:使用上限
	}
	for _, c := range cases {
		if got := ls.effectiveTTL(c.in); got != c.want {
			t.Errorf("effectiveTTL(%v) = %v, want %v", c.in, got, c.want)
		}
	}
}

func TestNewRedisLockSystem_DefaultTTL(t *testing.T) {
	if got := NewRedisLockSystem(nil, 0).maxTTL; got != DefaultLockTTL {
		t.Errorf("maxTTL = %v, want %v", got, DefaultLockTTL)
	}
	if got := NewRedisLockSystem(nil, 5*time.Minute).maxTTL; got != 5*time.Minute {
		t.Errorf("maxTTL = %v, want 5m", got)
	}
}

// ============================================================================
// 冲突语义:独占 / 共享 / 深度
// ============================================================================

func entry(root string, shared, zero bool) *lockEntry {
	return &lockEntry{Root: root, Shared: shared, ZeroDepth: zero, Duration: int64(time.Hour)}
}

func TestLocksConflict_Exclusive(t *testing.T) {
	cases := []struct {
		name         string
		newRoot      string
		newShared    bool
		newZero      bool
		existing     *lockEntry
		wantConflict bool
	}{
		{"exclusive same path", "/a", false, true, entry("/a", false, true), true},
		{"exclusive child vs ancestor infinite", "/a/b", false, true, entry("/a", false, false), true},
		{"exclusive child vs ancestor zero-depth", "/a/b", false, true, entry("/a", false, true), false},
		{"exclusive parent(infinite) vs descendant", "/a", false, false, entry("/a/b", false, true), true},
		{"exclusive parent(zero) vs descendant", "/a", false, true, entry("/a/b", false, true), false},
		{"unrelated paths", "/a", false, true, entry("/b", false, true), false},
		{"root infinite covers any", "/x/y", false, true, entry("/", false, false), true},
	}
	for _, c := range cases {
		if got := locksConflict(c.newRoot, c.newShared, c.newZero, c.existing); got != c.wantConflict {
			t.Errorf("%s: locksConflict = %v, want %v", c.name, got, c.wantConflict)
		}
	}
}

func TestLocksConflict_Shared(t *testing.T) {
	cases := []struct {
		name         string
		newShared    bool
		existing     *lockEntry
		wantConflict bool
	}{
		{"shared vs shared same path → coexist", true, entry("/a", true, true), false},
		{"shared vs exclusive same path → conflict", true, entry("/a", false, true), true},
		{"exclusive vs shared same path → conflict", false, entry("/a", true, true), true},
		{"shared child vs shared ancestor infinite → coexist", true, entry("/a", true, false), false},
		{"shared child vs exclusive ancestor infinite → conflict", true, entry("/a", false, false), true},
	}
	for _, c := range cases {
		if got := locksConflict("/a", c.newShared, true, c.existing); got != c.wantConflict {
			t.Errorf("%s: locksConflict = %v, want %v", c.name, got, c.wantConflict)
		}
	}
}

func TestLockCovers(t *testing.T) {
	cases := []struct {
		name string
		e    *lockEntry
		path string
		want bool
	}{
		{"exact", entry("/a/b", false, true), "/a/b", true},
		{"infinite ancestor covers child", entry("/a", false, false), "/a/b/c", true},
		{"zero-depth ancestor does not cover child", entry("/a", false, true), "/a/b", false},
		{"descendant does not cover parent", entry("/a/b", false, false), "/a", false},
		{"root infinite covers all", entry("/", false, false), "/x", true},
	}
	for _, c := range cases {
		if got := lockCovers(c.e, c.path); got != c.want {
			t.Errorf("%s: lockCovers = %v, want %v", c.name, got, c.want)
		}
	}
}

func TestIsAncestor(t *testing.T) {
	cases := []struct {
		anc, node string
		want      bool
	}{
		{"/a", "/a/b", true},
		{"/a", "/ab", false}, // 段边界,不误判前缀
		{"/", "/x", true},
		{"/", "/", false},
		{"/a", "/a", false},
		{"/a/b", "/a", false},
	}
	for _, c := range cases {
		if got := isAncestor(c.anc, c.node); got != c.want {
			t.Errorf("isAncestor(%q,%q) = %v, want %v", c.anc, c.node, got, c.want)
		}
	}
}

func TestIsExpired(t *testing.T) {
	now := time.Now()
	cases := []struct {
		name string
		e    *lockEntry
		want bool
	}{
		{"not yet expired", &lockEntry{Duration: int64(time.Minute), CreatedAt: now.UnixNano()}, false},
		{"expired", &lockEntry{Duration: int64(time.Second), CreatedAt: now.Add(-2 * time.Second).UnixNano()}, true},
		{"legacy infinite", &lockEntry{Duration: -1, CreatedAt: now.Add(-time.Hour).UnixNano()}, false},
		{"zero duration", &lockEntry{Duration: 0, CreatedAt: now.Add(-time.Hour).UnixNano()}, false},
	}
	for _, c := range cases {
		if got := isExpired(c.e, now); got != c.want {
			t.Errorf("%s: isExpired = %v, want %v", c.name, got, c.want)
		}
	}
}

// ============================================================================
// 用户名隔离
// ============================================================================

func TestPathKeyUserIsolation(t *testing.T) {
	alice := &RedisLockSystem{username: "alice", maxTTL: DefaultLockTTL}
	bob := &RedisLockSystem{username: "bob", maxTTL: DefaultLockTTL}

	ka, kb := alice.pathKey("/docs/a.txt"), bob.pathKey("/docs/a.txt")
	if ka == kb {
		t.Fatalf("same-path locks for different users must use different keys, both %q", ka)
	}
	if alice.tokensKey() == bob.tokensKey() {
		t.Fatal("per-user token sets must differ")
	}
}

func TestForUser(t *testing.T) {
	base := NewRedisLockSystem(nil, DefaultLockTTL)
	if base.username != anonymousLockUser {
		t.Fatalf("base username = %q, want %q", base.username, anonymousLockUser)
	}

	view := base.forUser("", nil)
	if view.username != anonymousLockUser {
		t.Errorf("empty username should map to %q, got %q", anonymousLockUser, view.username)
	}
	if base.username != anonymousLockUser {
		t.Errorf("forUser must not mutate the shared instance, got %q", base.username)
	}

	view2 := base.forUser("alice", nil)
	if view2.username != "alice" {
		t.Errorf("username = %q, want alice", view2.username)
	}
	if base.username != anonymousLockUser {
		t.Errorf("forUser must not mutate the shared instance, got %q", base.username)
	}
}
