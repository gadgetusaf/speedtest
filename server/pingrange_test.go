package main

import (
	"strings"
	"testing"
)

func TestPingRange(t *testing.T) {
	for ping, ok := range map[string]bool{
		`"low":14,"high":18.004`: true,
		`"low":14`:               false,
		`"high":18`:              false,
		`"low":12,"high":18`:     false,
		`"low":16,"high":18`:     false,
		`"low":14,"high":31`:     false,
	} {
		r, err := readResult(strings.NewReader(`{"ping":{"median":15,"min":13,"max":30,"jitter":1,"spikes":0,"count":50,` + ping + `},"download":9,"upload":9,"downloadPing":null,"uploadPing":null}`))
		if (err == nil) != ok {
			t.Errorf("%s: %v", ping, err)
		}
		if ok && err == nil && *r.Ping.High != 18 {
			t.Errorf("not rounded: %v", *r.Ping.High)
		}
	}
	for link, ok := range map[string]bool{
		"1_mjq2k1c0_94.2_18.1_15,13,30,1,0,50,14,18_n_n":               true,
		"1_mjq2k1c0_94.2_18.1_15,13,30,1,0,50_n_n":                     true,
		"1_mjq2k1c0_94.2_18.1_15,13,30,1,0,50,14_n_n":                  false,
		"1_mjq2k1c0_94.2_18.1_15,13,30,1,0,50_15,13,30,1,0,50,14,18_n": false,
	} {
		if packedResult.MatchString(link) != ok {
			t.Errorf("%s: want %v", link, ok)
		}
	}
}
