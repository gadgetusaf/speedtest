package main

import (
	"encoding/json"
	"io"
	"log"
	"net/http"
)

// benchPage runs the engine and reports the result to the server, so the same
// check works in any browser, including one on a phone.
const benchPage = `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width">
<title>Speed test bench</title>
<link rel="icon" href="data:,">
<style>body { font: 18px/1.5 system-ui; margin: 2rem } button { font-size: 1.5rem; padding: .5rem 1.5rem }</style>
<h1>Bench</h1>
<button id="run">Run test</button>
<pre id="out">Ready</pre>
<script type="module">
import { runSpeedTest } from "/engine.js";
const params = new URLSearchParams(location.search);
const out = document.getElementById("out");
const button = document.getElementById("run");
button.onclick = async () => {
  button.disabled = true;
  const live = { ping: [], download: [], upload: [] };
  const took = {};
  const report = { tag: params.get("tag") ?? "", hidden: document.hidden };
  try {
    report.result = await runSpeedTest({
      early: params.has("early"),
      onProgress: ({ phase, value, t }) => {
        took[phase] = t;
        live[phase].push(+value.toFixed(2));
        out.textContent = phase + " " + value.toFixed(1);
      },
    });
  } catch (e) {
    report.error = String(e?.message ?? e);
  }
  report.live = live;
  report.took = took;
  out.textContent = JSON.stringify(report.result ?? report.error, null, 2);
  const res = await fetch("/api/report", { method: "POST", body: JSON.stringify(report) }).catch(() => null);
  out.textContent += res?.ok ? "\n\nSent. Thank you!" : "\n\nCould not send the report.";
  button.disabled = false;
};
if (params.has("auto")) button.click();
</script>
</html>`

// withBench adds the dev-only bench page and its report endpoint.
func withBench(next http.Handler) http.Handler {
	mux := http.NewServeMux()
	mux.Handle("/", next)
	mux.HandleFunc("GET /bench", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		io.WriteString(w, benchPage)
	})
	mux.HandleFunc("POST /api/report", func(w http.ResponseWriter, r *http.Request) {
		var report json.RawMessage
		if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 64<<10)).Decode(&report); err != nil {
			http.Error(w, "invalid report", http.StatusBadRequest)
			return
		}
		line, _ := json.Marshal(map[string]any{"agent": r.UserAgent(), "report": report})
		log.Printf("report %s", line)
		w.WriteHeader(http.StatusNoContent)
	})
	return mux
}
