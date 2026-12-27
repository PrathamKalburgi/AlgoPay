# Lusion-Inspired Design System Brief — AlgoPay Oracle v2.0

Source scouted: `https://lusion.co/` (host-verified via browser subagent, Dec 27, 2026).

## 1. Color Palette & Hard Polarity Flips

| Token | Hex / Value | Role |
|---|---|---|
| `--bg-light` | `#f0f1fa` | Primary light canvas (cool lavender-tinted off-white: Hero, Architecture/Thesis, Featured Use Cases, Protocol Goals intro) |
| `--bg-light-muted` | `#e4e6ef` | Secondary cool off-white surface (code blocks, subtle table zebra, muted inputs) |
| `--bg-white` | `#ffffff` | Pure white surface (Footer, floating menu cards, pill buttons on dark surfaces) |
| `--bg-dark` | `#000000` | Deep obsidian canvas (Hero 3D stage card, Immersive Trust/PQ section, Final CTA, Next-Page bar, dark telemetry console) |
| `--bg-dark-surface` | `#0b0b12` | Subtle obsidian undertone / card fill in dark sections & Demo/Dashboard panels |
| `--bg-dark-elevated` | `#161824` | Elevated panel/input surface inside dark Dashboard/Demo views |
| `--ink-dark` | `#000000` | Primary dark ink on light sections |
| `--ink-muted-light` | `#4c5163` | Accessible supporting body ink on `#f0f1fa` (≥7:1 contrast!) |
| `--ink-light` | `#ffffff` | Primary light ink on `#000000` / `#0b0b12` |
| `--ink-muted-dark` | `#a4a8bc` | Accessible supporting ink on `#000000` / `#0b0b12` (≥7:1 contrast!) |
| `--pill-dark` | `#2b2e3a` | Primary dark header pill surface (`TRY DEMO •`) |
| `--blue` | `#1a2ffb` | Electric cobalt blue primary accent (canvas ribbon, hover highlights, active indicators) |
| `--blue-deep` | `#071bdf` | Deep cobalt pressed/gradient endpoint |
| `--header-blue` | `#0016ec` | Floating menu hover pill fill |
| `--cyan-ribbon` | `#00d9e8` | Ribbon gradient start (`#00d9e8` → `#1a2ffb`) |
| `--violet` | `#8832f7` | Secondary accent (Falcon-1024 / PQ visual moments) |
| `--lime` | `#c1ff00` | Confirmed / live status micro-accent (on dark `#000` only for ≥14:1 contrast!) |
| `--danger` | `#ff4c41` | Error / revoked state |
| `--border-light` | `rgba(0, 0, 0, 0.12)` | Hairline borders on `#f0f1fa` / `#fff` |
| `--border-dark` | `rgba(255, 255, 255, 0.14)` | Hairline borders on `#000` / `#0b0b12` |

**Polarity Rhythm (LandingPage):**
- `is-white-bg` (`#f0f1fa` canvas, `#000` ink): Hero (+ rounded `#000` interactive canvas stage card) → Thesis / Bold Ideas → Interactive Payment Flow / SDK Stage → Featured Use-Case Grid (2-col asymmetric 16:10 rounded cards) → APC-2 Architecture Intro
- `is-black-bg` (`#000000` canvas, `#fff` ink): Post-Quantum / Multi-Oracle Security Immersive Band (Falcon-1024 + BLS12-381 Quorum + 2027 ML-DSA-65) → Final CTA ("Verify your first fiat payment on-chain.")
- `is-footer-white` (`#ffffff` canvas, `#000` ink): 12-column Footer (links + SDK quickstart copy input + circular `↑` back-to-top button)
- Next-Page Rail (`#000000` canvas, `#fff` ink): 5-crosshair rail + `OPEN LIVE DEMO` / `DASHBOARD ———→`

## 2. Typography
- **Primary Display & Body:** `Space Grotesk` (`400`, `500`, `600`, `700`) — clean geometric grotesque closely matching Aeonik's crisp proportions (zero paid license needed!) + `Inter` fallback.
- **Technical / Hashes / Mono:** `IBM Plex Mono` (`400`, `500`) for transaction IDs, `oracle_key_id`, `canonical_id`, code blocks, and micro eyebrows.
- **Scale & Hierarchy:**
  - Hero statement: `clamp(1.75rem, 2.7vw, 3.25rem)`, `line-height: 1.08`, sentence case, crisp weight `400–500`
  - Section display headlines: `clamp(2.5rem, 5.2vw, 5.75rem)`, `line-height: 1.0`, `letter-spacing: -0.03em`
  - Nav pills & controls: `0.8125rem` (`13px`), `font-weight: 500`, `letter-spacing: 0.04em`, uppercase
  - Case-study / capability cards: `IBM Plex Mono` micro metadata line above large `clamp(1.5rem, 2.4vw, 2.5rem)` title
  - Note: honor OS text scale (`rem`/`clamp`, no rigid px body locks!) and accessible contrast everywhere (`>= 4.5:1`).

## 3. Shape, Grid & Signature Motifs
- **12-column asymmetric CSS grid:** `grid-template-columns: repeat(12, minmax(0, 1fr))`, `gap: clamp(16px, 2vw, 32px)`, horizontal padding `clamp(20px, 5vw, 72px)`.
- **Radii:** `--radius-card: 20px` (14px on mobile) for stage cards, showcase thumbnails, and floating menu cards; `--radius-pill: 9999px` for header/CTA pills & circular buttons; `--radius-input: 16px` for inputs & controls.
- **Header (`pointer-events: none` wrapper, `auto` on controls):**
  - Left: crisp `ALGOPAY` geometric wordmark (auto-inverts `#000` ↔ `#fff` via `IntersectionObserver` polarity class `is-light-header` / `is-dark-header`).
  - Right: compact pill cluster: Live Network dot pill (`TESTNET` / `MAINNET`), dark `#2b2e3a` `LIVE DEMO •` pill, white/light `MENU ••` pill (2 rotating dots on hover/open).
  - **Floating 3-Card Menu Overlay (top-right, NOT full-screen curtain!):** (1) Nav card (`HOME`, `LIVE DEMO`, `DASHBOARD`, `GITHUB ↗` with `#0016ec` hover pill fill), (2) Quick-install card (`npm i @algopayoracle/oracle-sdk` with click-to-copy button), (3) Black `#000` `APC-2 SPEC ↗` card. Dismisses via `Esc`, click-outside, or close button (focus trap / restore focus cleanly).
- **Signature Motifs (pure React + CSS + lightweight 2D Canvas — zero heavy Three.js/WebGL bloat!):**
  1. **5-Crosshair Architectural Rails (`+  +  +  +  +`)** framing Hero explore strip, Pipeline stage, Final CTA, and Next-Page bar; subtle `90deg` scroll-linked rotation (skipped under `prefers-reduced-motion`).
  2. **Kinetic 2D `<canvas>` Hero & Ribbon:** interactive rotating geometric 3D-projected cobalt/cyan/white lattice crosses & smooth sweeping `#00d9e8 → #1a2ffb` ribbon curve behind editorial sections (paused cleanly when tab hidden or `prefers-reduced-motion: reduce`).
  3. **Kinetic Card Hover Roll:** on featured use-case cards, `→` arrow slides in from left shifting title right with subtle stacked vertical text roll (`cubic-bezier(0.4, 0, 0.1, 1)`).
  4. **Expanding Left-Origin Underlines** (`scaleX(0 → 1)`) on footer & inline links.
  5. **Hard Polarity Inversion:** Demo & Dashboard stay ultra-crisp, high-contrast functional tools anchored in `#f0f1fa` / `#000` / `#ffffff` with `#1a2ffb` cobalt interactive accents and `#c1ff00` (on `#000`) / `#0a7a2f` (on `#f0f1fa`) verified badges — keeping zero neon slop while unmistakably feeling like Lusion's studio craft!
- **Modern Web Guidance requirements (`tabs`, `responsive-table`, `color`, `carousel`):**
  - Accessible ARIA `role="tablist"` / keyboard arrow nav + scrollable overflow on Dashboard tabs (works flawlessly on mobile & desktop).
  - Semantic `<table>` with responsive horizontal scroll wrapper + `scope="col"` on Transactions table (sticky header, keyboard row selection).
  - Explicit `color-scheme` + forced-colors compatibility + WCAG AA contrast on every pill, badge, and status label.
  - Native `prefers-reduced-motion: reduce` disables all canvas animation loops and roll transforms cleanly.
