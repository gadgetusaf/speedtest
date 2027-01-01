package main

import (
	"encoding/json"
	"os"
	"slices"
	"strings"
	"testing"
)

// The page says the same about the same hours: tests/unit/finder.use.test.ts reads this file too.
func TestSharedUsage(t *testing.T) {
	b, err := os.ReadFile("testdata/usage.json")
	if err != nil {
		t.Fatal(err)
	}
	var cases []struct {
		Name   string
		Hours  []hour
		Remark bool     // that slow pings often come from the home's own use
		Use    []string // what useText says
	}
	if err := json.Unmarshal(b, &cases); err != nil || len(cases) < 10 {
		t.Fatal(err, len(cases))
	}
	for _, c := range cases {
		for i := range c.Hours {
			c.Hours[i].At, c.Hours[i].Watched = ms(i*3_600_000), 3_600_000
		}
		remark := slices.ContainsFunc(troubles(c.Hours, c.Hours), func(s string) bool { return strings.HasPrefix(s, "Slow pings on the line often come from") })
		if remark != c.Remark {
			t.Errorf("%s: remark %v, want %v", c.Name, remark, c.Remark)
		}
		if got := useText(c.Hours, c.Hours); !slices.Equal(got, c.Use) {
			t.Errorf("%s: %q, want %q", c.Name, got, c.Use)
		}
	}
}
