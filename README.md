# grade.rossprogram.org

Formative grading platform for Ross courses. See [PLAN.md](PLAN.md) for the
product and [ARCHITECTURE.md](ARCHITECTURE.md) for the design.

## Status: build step 1, pen and PDF spike

`packages/client` is the pen spike (ARCHITECTURE.md §4.5): pdf.js pages on a
desk, ink drawn from coalesced pointer events, strokes committed on pen-up to
the Yjs `strokes` map defined in `packages/shared`. There's no server: the layer
is kept in `localStorage` and mirrored between tabs over `BroadcastChannel`.

```sh
npm install
npm run dev        # Vite on :5173, listening on the LAN
npm test           # schema/validator tests in packages/shared
npm run typecheck
```

### Testing on an iPad

1. Run `npm run dev` and open `http://<this machine's LAN IP>:5173/` in
   Safari on the iPad (iPadOS 17.4+; pdf.js needs recent Safari).
2. A generated three-page sample opens by default. Use **open PDF…** for a
   real scan, or `?pdf=<url>`.
3. Pencil draws, fingers scroll. The **latency** box reports, per stroke, the
   sample rate and input→draw and input→next-frame times. Those numbers cover
   our code only; glass-to-glass latency needs a slow-motion camera.
4. Open a second tab on the same PDF to act as a second grader: strokes
   arrive through the same observer path the WebSocket will use, and undo
   stays scoped to each tab's own strokes.

Things to judge on the device: Pencil latency and pressure feel; palm
resting while writing; no scroll, selection or magnifier from the Pencil;
finger scrolling stays smooth with many strokes; memory on long scans
(only pages near the viewport hold canvases).
