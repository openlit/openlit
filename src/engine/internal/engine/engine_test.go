package engine

import (
	"fmt"
	"slices"
	"testing"
	"time"

	"github.com/openlit/openlit/engine/internal/rules"
	"github.com/openlit/openlit/engine/internal/signal"
)

type captureSink struct{ findings []Finding }

func (c *captureSink) Emit(f Finding) { c.findings = append(c.findings, f) }

func errorRateRule() rules.Rule {
	return rules.Rule{
		ID: "builtin.error_rate", Name: "Error rate", Kind: "threshold", Mode: rules.ModeWindow,
		Severity: "warning", GroupBy: []string{"service"}, Metric: "error_rate", Operator: "gt",
		Threshold: 0.5, WindowSec: 300, MinSamples: 4, CooldownSec: 60,
	}
}

func sig(org, project, env, status string) signal.Signal {
	return signal.Signal{OrganisationID: org, ProjectID: project, Environment: env, Service: "svc", Model: "m", Status: status, TraceID: "t", SpanID: "s"}
}

func newEngine(t *testing.T, rs ...rules.Rule) (*Engine, *captureSink, *time.Time) {
	t.Helper()
	sink := &captureSink{}
	e := New(sink)
	now := time.Unix(1_000_000, 0)
	e.now = func() time.Time { return now }
	if n := e.SetRules(rs); n != len(rs) {
		t.Fatalf("expected %d valid rules, got %d", len(rs), n)
	}
	return e, sink, &now
}

func TestWindowFiresAndResolves(t *testing.T) {
	e, sink, now := newEngine(t, errorRateRule())
	for i := 0; i < 4; i++ {
		e.Observe(sig("o", "p", "prod", "error"), *now)
	}
	e.Tick()
	if len(sink.findings) != 1 || sink.findings[0].State != StateFiring {
		t.Fatalf("expected firing, got %+v", sink.findings)
	}
	f := sink.findings[0]
	if f.OrganisationID != "o" || f.ProjectID != "p" || f.Environment != "prod" || f.Group["service"] != "svc" || f.Value != 1 {
		t.Fatalf("unexpected finding %+v", f)
	}
	e.Tick()
	if len(sink.findings) != 1 {
		t.Fatal("must not re-fire while firing")
	}
	*now = now.Add(301 * time.Second)
	e.Tick()
	if len(sink.findings) != 2 || sink.findings[1].State != StateResolved || sink.findings[1].DedupeKey != f.DedupeKey {
		t.Fatalf("expected resolve with same dedupe key, got %+v", sink.findings)
	}
}

func TestReorderedGroupByKeepsFiringWindow(t *testing.T) {
	r := errorRateRule()
	r.GroupBy = []string{"service", "model"}
	e, sink, now := newEngine(t, r)
	for i := 0; i < 4; i++ {
		e.Observe(sig("o", "p", "prod", "error"), *now)
	}
	e.Tick()
	if len(sink.findings) != 1 || sink.findings[0].State != StateFiring {
		t.Fatalf("expected firing, got %+v", sink.findings)
	}
	r.GroupBy = []string{"model", "service"}
	e.SetRules([]rules.Rule{r})
	*now = now.Add(301 * time.Second)
	e.Tick()
	if len(sink.findings) != 2 || sink.findings[1].State != StateResolved ||
		sink.findings[1].DedupeKey != sink.findings[0].DedupeKey {
		t.Fatalf("expected the same finding to resolve, got %+v", sink.findings)
	}
}

func TestNewRevisionFiresAgainWhileTheBreachContinues(t *testing.T) {
	r := errorRateRule()
	r.Revision = 1
	e, sink, now := newEngine(t, r)
	breach := func() {
		for i := 0; i < 4; i++ {
			e.Observe(sig("o", "p", "prod", "error"), *now)
		}
		e.Tick()
	}
	breach()
	e.SetRules([]rules.Rule{r})
	breach()
	if len(sink.findings) != 1 || sink.findings[0].Revision != 1 {
		t.Fatalf("expected one finding of revision 1, got %+v", sink.findings)
	}
	r.Revision = 3
	e.SetRules([]rules.Rule{r})
	breach()
	if len(sink.findings) != 2 || sink.findings[1].State != StateFiring || sink.findings[1].Revision != 3 ||
		sink.findings[1].DedupeKey != sink.findings[0].DedupeKey {
		t.Fatalf("expected the same finding to fire for revision 3, got %+v", sink.findings)
	}
	*now = now.Add(301 * time.Second)
	e.Tick()
	if len(sink.findings) != 3 || sink.findings[2].State != StateResolved || sink.findings[2].Revision != 3 {
		t.Fatalf("expected revision 3 to resolve, got %+v", sink.findings)
	}
}

func TestFirstRevisionsFromUpgradedServer(t *testing.T) {
	for _, tc := range []struct {
		name     string
		revision int
		want     []string
	}{
		{"unchanged rule keeps its firing window", 1, []string{StateFiring, StateResolved}},
		{"rule restarted before the first refresh fires again", 2, []string{StateFiring, StateFiring, StateResolved}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r := errorRateRule()
			e, sink, now := newEngine(t, r)
			breach := func() {
				for i := 0; i < 4; i++ {
					e.Observe(sig("o", "p", "prod", "error"), *now)
				}
				e.Tick()
			}
			breach()
			r.Revision = tc.revision
			e.SetRules([]rules.Rule{r})
			breach()
			*now = now.Add(301 * time.Second)
			e.Tick()
			var got []string
			for _, f := range sink.findings {
				got = append(got, f.State)
			}
			if !slices.Equal(got, tc.want) {
				t.Fatalf("expected %v, got %v", tc.want, got)
			}
		})
	}
}

func TestMinSamplesPreventsNoise(t *testing.T) {
	e, sink, now := newEngine(t, errorRateRule())
	e.Observe(sig("o", "p", "prod", "error"), *now)
	e.Tick()
	if len(sink.findings) != 0 {
		t.Fatal("single error must not fire")
	}
}

func TestTenantWindowsAreIsolated(t *testing.T) {
	e, sink, now := newEngine(t, errorRateRule())
	for i := 0; i < 2; i++ {
		e.Observe(sig("orgA", "p", "prod", "error"), *now)
		e.Observe(sig("orgB", "p", "prod", "error"), *now)
		e.Observe(sig("orgA", "p", "staging", "error"), *now)
	}
	e.Tick()
	if len(sink.findings) != 0 {
		t.Fatalf("samples from different tenants must not combine, got %+v", sink.findings)
	}
}

func TestScopedRuleOnlyAppliesToItsTenant(t *testing.T) {
	r := errorRateRule()
	r.ID = "custom.1"
	r.Scope = rules.Scope{OrganisationID: "orgA", ProjectID: "p"}
	e, sink, now := newEngine(t, r)
	for i := 0; i < 4; i++ {
		e.Observe(sig("orgB", "p", "prod", "error"), *now)
	}
	e.Tick()
	if len(sink.findings) != 0 {
		t.Fatal("rule scoped to orgA fired for orgB")
	}
	for i := 0; i < 4; i++ {
		e.Observe(sig("orgA", "p", "prod", "error"), *now)
	}
	e.Tick()
	if len(sink.findings) != 1 || sink.findings[0].OrganisationID != "orgA" {
		t.Fatalf("expected orgA finding, got %+v", sink.findings)
	}
}

func TestInstantRuleCooldown(t *testing.T) {
	r := rules.Rule{
		ID: "custom.compliance", Name: "Unapproved provider", Kind: "compliance", Mode: rules.ModeInstant,
		Severity: "critical", GroupBy: []string{"provider"}, CooldownSec: 60,
		Match: []rules.Condition{{Field: "provider", Op: "not_in", Values: []string{"openai"}}},
	}
	e, sink, now := newEngine(t, r)
	s := sig("o", "p", "prod", "ok")
	s.Provider = "deepseek"
	e.Observe(s, *now)
	e.Observe(s, *now)
	if len(sink.findings) != 1 || sink.findings[0].Kind != "compliance" {
		t.Fatalf("expected one compliance finding, got %+v", sink.findings)
	}
	allowed := s
	allowed.Provider = "openai"
	e.Observe(allowed, *now)
	if len(sink.findings) != 1 {
		t.Fatal("allowed provider must not fire")
	}
	*now = now.Add(61 * time.Second)
	e.Observe(s, *now)
	if len(sink.findings) != 2 {
		t.Fatal("expected re-fire after cooldown")
	}
}

func TestInstantCooldownSurvivesRuleRefreshes(t *testing.T) {
	r := rules.Rule{
		ID: "alert.r1", Name: "Errors", Kind: "threshold", Mode: rules.ModeInstant, Severity: "warning", Revision: 2,
		GroupBy: []string{"service"}, CooldownSec: 900,
		Match: []rules.Condition{{Field: "status", Op: "eq", Values: []string{"error"}}},
	}
	e, sink, now := newEngine(t, r)
	e.Observe(sig("o", "p", "prod", "error"), *now)
	for _, rs := range [][]rules.Rule{{r}, {}, {r}} {
		e.SetRules(rs)
		e.Observe(sig("o", "p", "prod", "error"), *now)
	}
	if len(sink.findings) != 1 {
		t.Fatalf("expected one finding within the cooldown, got %+v", sink.findings)
	}
	if sink.findings[0].Revision != 0 {
		t.Fatal("an instant finding must not carry a revision")
	}
	*now = now.Add(901 * time.Second)
	e.Observe(sig("o", "p", "prod", "error"), *now)
	if len(sink.findings) != 2 {
		t.Fatal("expected re-fire after cooldown")
	}
}

func TestUnscopedSignalsIgnored(t *testing.T) {
	e, sink, now := newEngine(t, errorRateRule())
	for i := 0; i < 10; i++ {
		e.Observe(sig("", "p", "prod", "error"), *now)
	}
	e.Tick()
	if len(sink.findings) != 0 || e.Stats().Observed != 0 {
		t.Fatal("signals without full tenant must be ignored")
	}
}

func TestRecentKeepsEverySignalAndIsolatesTenants(t *testing.T) {
	e, _, now := newEngine(t)
	e.SetLimits(Limits{RecentPerTenant: 1})
	a := sig("orgA", "p", "prod", "ok")
	a.Service = "first"
	b := sig("orgB", "p", "prod", "error")
	b.Service = "other"
	c := sig("orgA", "p", "prod", "ok")
	c.Service = "second"
	e.Observe(a, *now)
	e.Observe(b, *now)
	e.Observe(c, *now)
	got := e.Recent("orgA", "p", "prod", 10)
	if len(got) != 1 || got[0].Service != "second" {
		t.Fatalf("expected only the newest orgA signal, got %+v", got)
	}
	other := e.Recent("orgB", "p", "prod", 10)
	if len(other) != 1 || other[0].Service != "other" {
		t.Fatalf("orgB signal must stay visible, got %+v", other)
	}
	if e.Recent("", "p", "prod", 10) != nil || len(e.Recent("orgA", "p", "staging", 10)) != 0 {
		t.Fatal("missing or different tenant must return nothing")
	}
}

func TestInvalidRulesSkipped(t *testing.T) {
	e := New(nil)
	n := e.SetRules([]rules.Rule{
		{ID: "bad.metric", Mode: rules.ModeWindow, Metric: "nope", Operator: "gt", WindowSec: 60},
		{ID: "bad.mode", Mode: "x"},
		{ID: "bad.instant", Mode: rules.ModeInstant},
		{ID: "bad.prompt", Mode: rules.ModeInstant, Match: []rules.Condition{{Field: "gen_ai.prompt", Op: "contains", Values: []string{"x"}}}},
		errorRateRule(),
	})
	if n != 1 {
		t.Fatalf("expected 1 valid rule, got %d", n)
	}
}

func TestAttributeRuleFiresForAllowlistedField(t *testing.T) {
	rule := rules.Rule{
		ID: "custom.tool", Name: "Shell tool", Kind: "security", Mode: rules.ModeInstant,
		Severity: "critical", CooldownSec: 60,
		Match:   []rules.Condition{{Field: "gen_ai.tool.name", Op: "eq", Values: []string{"shell"}}},
		GroupBy: []string{"user.id"},
	}
	// user.id is opt-in personal data; the operator must allowlist it.
	signal.SetExtraAttributes("user.id")
	t.Cleanup(func() { signal.SetExtraAttributes("") })
	e, sink, now := newEngine(t, rule)
	miss := sig("o", "p", "prod", "ok")
	miss.Attrs = map[string]string{"gen_ai.tool.name": "search", "user.id": "u1", "gen_ai.prompt": "secret"}
	e.Observe(miss, *now)
	hit := sig("o", "p", "prod", "ok")
	hit.SpanID = "s2"
	hit.Attrs = map[string]string{"gen_ai.tool.name": "shell", "user.id": "u1", "gen_ai.prompt": "secret"}
	e.Observe(hit, *now)
	if len(sink.findings) != 1 || sink.findings[0].Group["user.id"] != "u1" {
		t.Fatalf("expected one finding grouped by user.id, got %+v", sink.findings)
	}
	recent := e.Recent("o", "p", "prod", 10)
	if len(recent) != 2 || recent[0].Attributes["gen_ai.tool.name"] != "shell" {
		t.Fatalf("inspector attributes = %+v", recent)
	}
	if _, ok := recent[0].Attributes["gen_ai.prompt"]; ok {
		t.Fatal("inspector must not show prompt text")
	}
}

func modelRule() rules.Rule {
	return rules.Rule{
		ID: "builtin.latency", Name: "Latency", Kind: "threshold", Mode: rules.ModeWindow,
		Severity: "warning", GroupBy: []string{"model"}, Metric: "error_rate", Operator: "gt",
		Threshold: 0.5, WindowSec: 60, MinSamples: 1, CooldownSec: 60,
	}
}

func TestWindowCapsPerTenantAndGlobal(t *testing.T) {
	e, _, now := newEngine(t, modelRule())
	e.SetLimits(Limits{MaxWindowsPerTenant: 3, MaxWindows: 5})
	for i := 0; i < 50; i++ {
		s := sig("orgA", "p", "prod", "ok")
		s.Model = fmt.Sprintf("random-%d", i)
		e.Observe(s, *now)
	}
	st := e.Stats()
	if st.Windows != 3 || st.DroppedWindows != 47 {
		t.Fatalf("per-tenant cap not enforced: %+v", st)
	}
	for i := 0; i < 10; i++ {
		s := sig(fmt.Sprintf("org%d", i), "p", "prod", "ok")
		e.Observe(s, *now)
	}
	if st := e.Stats(); st.Windows != 5 {
		t.Fatalf("global cap not enforced: %+v", st)
	}
}

func TestHighCardinalityRuleCannotStarveOthers(t *testing.T) {
	noisy := modelRule()
	noisy.ID = "alert.noisy"
	quiet := modelRule()
	quiet.ID = "alert.quiet"
	quiet.GroupBy = []string{"service"}
	e, _, now := newEngine(t, noisy, quiet)
	e.SetLimits(Limits{MaxWindowsPerTenant: 10, MaxWindowsPerRule: 4})
	for i := 0; i < 50; i++ {
		s := sig("orgA", "p", "prod", "ok")
		s.Model = fmt.Sprintf("resp-%d", i)
		e.Observe(s, *now)
	}
	if got := e.ruleWindows["alert.noisy"]; got != 4 {
		t.Fatalf("noisy rule windows = %d, want 4", got)
	}
	if got := e.ruleWindows["alert.quiet"]; got != 1 {
		t.Fatalf("quiet rule must still get a window, got %d", got)
	}
	for key, w := range e.windows {
		e.dropWindow(key, w)
	}
	if len(e.ruleWindows) != 0 || len(e.tenantWindows) != 0 {
		t.Fatalf("window counters not released: %v %v", e.ruleWindows, e.tenantWindows)
	}
}

func TestSamplesPerWindowCapped(t *testing.T) {
	e, _, now := newEngine(t, modelRule())
	e.SetLimits(Limits{MaxSamplesPerWindow: 10})
	for i := 0; i < 100; i++ {
		e.Observe(sig("o", "p", "prod", "ok"), *now)
	}
	for _, w := range e.windows {
		if len(w.samples) != 10 {
			t.Fatalf("samples = %d", len(w.samples))
		}
	}
}

func TestIdleWindowsEvicted(t *testing.T) {
	e, _, now := newEngine(t, modelRule())
	e.Observe(sig("o", "p", "prod", "ok"), *now)
	*now = now.Add(121 * time.Second)
	e.Tick()
	if st := e.Stats(); st.Windows != 0 || st.Tenants != 0 {
		t.Fatalf("idle window kept: %+v", st)
	}
}

func TestFindingsRateLimitedPerTenant(t *testing.T) {
	rule := rules.Rule{
		ID: "custom.errors", Name: "Errors", Kind: "compliance", Mode: rules.ModeInstant,
		Severity: "critical", GroupBy: []string{"model"}, CooldownSec: 60,
		Match: []rules.Condition{{Field: "status", Op: "in", Values: []string{"error"}}},
	}
	e, sink, now := newEngine(t, rule)
	e.SetLimits(Limits{FindingsPerMinute: 2})
	for i := 0; i < 10; i++ {
		s := sig("orgA", "p", "prod", "error")
		s.Model = fmt.Sprintf("m-%d", i)
		e.Observe(s, *now)
	}
	other := sig("orgB", "p", "prod", "error")
	e.Observe(other, *now)
	byOrg := map[string]int{}
	for _, f := range sink.findings {
		byOrg[f.OrganisationID]++
	}
	if byOrg["orgA"] != 2 || byOrg["orgB"] != 1 {
		t.Fatalf("rate limit not per tenant: %+v", byOrg)
	}
	if e.Stats().RateLimited != 8 {
		t.Fatalf("stats = %+v", e.Stats())
	}
}

func TestEnvironmentNormalisedAndValidated(t *testing.T) {
	e, _, now := newEngine(t)
	e.Observe(sig("o", "p", "Production", "ok"), *now)
	if got := e.Recent("o", "p", "production", 10); len(got) != 1 {
		t.Fatalf("mixed-case env not normalised: %+v", got)
	}
	e.Observe(sig("o", "p", "bad env!", "ok"), *now)
	if st := e.Stats(); st.Invalid != 1 || st.Observed != 1 {
		t.Fatalf("invalid env not dropped: %+v", st)
	}
}

func TestRecentTenantsBounded(t *testing.T) {
	e, _, now := newEngine(t)
	e.SetLimits(Limits{MaxRecentTenants: 2})
	for _, org := range []string{"a", "b", "c"} {
		e.Observe(sig(org, "p", "prod", "ok"), *now)
	}
	if len(e.Recent("a", "p", "prod", 10)) != 0 || len(e.Recent("c", "p", "prod", 10)) != 1 {
		t.Fatal("least recent tenant must be evicted")
	}
}

type reentrantSink struct{ e *Engine }

func (r reentrantSink) Emit(Finding) { _ = r.e.Stats() }

func TestSinkCalledWithoutLock(t *testing.T) {
	e, _, now := newEngine(t, errorRateRule())
	e.sink = reentrantSink{e}
	for i := 0; i < 4; i++ {
		e.Observe(sig("o", "p", "prod", "error"), *now)
	}
	done := make(chan struct{})
	go func() { e.Tick(); close(done) }()
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("sink invoked while holding the engine lock")
	}
}
