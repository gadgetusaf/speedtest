import { mount } from "svelte";
import "./app.css";
import App from "./App.svelte";
import { applyAccent } from "./site.ts";

applyAccent(document.documentElement.style);
// Lets the page open offline. Not while developing, where it would get in the way. It saves all
// files, so it comes after the page has its own, or a slow line would carry both at once.
const onsettled = () => { if (import.meta.env.PROD) void navigator.serviceWorker?.register("/sw.js").catch(() => {}); };

mount(App, { target: document.getElementById("app")!, props: { onsettled } });
document.getElementById("old")?.remove();
