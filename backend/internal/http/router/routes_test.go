package router

import (
	"net/http"
	"sort"
	"testing"

	"scloud/internal/monitor"
)

func TestEvalHealth(t *testing.T) {
	online := func(name string) monitor.Status { return monitor.Status{Enabled: true, Online: true} }
	offline := func(name string) monitor.Status { return monitor.Status{Enabled: true, Online: false} }
	unconfigured := func(name string) monitor.Status { return monitor.Status{Enabled: false} }

	cases := []struct {
		name      string
		daemons   map[string]monitor.Status
		critical  []string
		wantCode  int
		wantState string
		wantDown  []string
	}{
		{
			name:      "无关键 daemon 名单 → 恒 ok",
			daemons:   map[string]monitor.Status{"indexer": offline("indexer")},
			critical:  nil,
			wantCode:  http.StatusOK,
			wantState: "ok",
		},
		{
			name:      "全部在线 → ok",
			daemons:   map[string]monitor.Status{"scanner": online("scanner"), "indexer": online("indexer"), "stats": online("stats")},
			critical:  []string{"scanner", "indexer", "stats"},
			wantCode:  http.StatusOK,
			wantState: "ok",
		},
		{
			name:      "关键 daemon 离线 → 503 degraded",
			daemons:   map[string]monitor.Status{"scanner": online("scanner"), "indexer": offline("indexer"), "stats": online("stats")},
			critical:  []string{"scanner", "indexer", "stats"},
			wantCode:  http.StatusServiceUnavailable,
			wantState: "degraded",
			wantDown:  []string{"indexer"},
		},
		{
			name:      "多个关键 daemon 离线 → 全部列出",
			daemons:   map[string]monitor.Status{"scanner": offline("scanner"), "indexer": offline("indexer"), "stats": online("stats")},
			critical:  []string{"scanner", "indexer", "stats"},
			wantCode:  http.StatusServiceUnavailable,
			wantState: "degraded",
			wantDown:  []string{"indexer", "scanner"},
		},
		{
			name:      "关键 daemon 未配置(Enabled=false) → 不计入,ok",
			daemons:   map[string]monitor.Status{"indexer": unconfigured("indexer"), "stats": online("stats")},
			critical:  []string{"indexer", "stats"},
			wantCode:  http.StatusOK,
			wantState: "ok",
		},
		{
			name:      "非关键 daemon 离线 → 不影响",
			daemons:   map[string]monitor.Status{"indexer": online("indexer"), "stats": online("stats"), "scanner": offline("scanner")},
			critical:  []string{"indexer", "stats"},
			wantCode:  http.StatusOK,
			wantState: "ok",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			code, state, down := evalHealth(tc.daemons, tc.critical)
			if code != tc.wantCode {
				t.Fatalf("code = %d, want %d", code, tc.wantCode)
			}
			if state != tc.wantState {
				t.Fatalf("state = %q, want %q", state, tc.wantState)
			}
			got := append([]string(nil), down...)
			sort.Strings(got)
			want := append([]string(nil), tc.wantDown...)
			sort.Strings(want)
			if len(got) != len(want) {
				t.Fatalf("unhealthy = %v, want %v", got, want)
			}
			for i := range want {
				if got[i] != want[i] {
					t.Fatalf("unhealthy = %v, want %v", got, want)
				}
			}
		})
	}
}
