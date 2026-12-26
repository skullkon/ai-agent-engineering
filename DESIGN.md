# DESIGN.md: AI & Agent Engineering Interactive Monograph

## Design Read & Mode

Reading this as: offline interactive technical monograph for senior backend engineers, in a warm archival paper and ink editorial style.

- **Mode (`impeccable`):** `Read` (long-form comprehension, reading measure, navigation clarity, and quiet craft lead).
- **Dial (`antislop`):** `ENERGY 1 / RHYTHM 2 / MOTION 1`
  - **ENERGY 1 (Calm):** Reading for 30 to 60 minutes requires low glare and zero visual shouting.
  - **RHYTHM 2 (Balanced):** Continuous prose breaks naturally at full-bleed technical figures, Mermaid diagrams, comparison tables, callouts, interactive engineering labs, and self-check recall blocks.
  - **MOTION 1 (Minimal):** Quick 150ms state transitions only (hover, drawer slide, popover open, progress bar width). Zero ambient pulses, scroll fades, or page-load choreography.

## Palette Tokens

Core palette: warm neutral paper/ink base + 1 deliberate primary accent (archival cobalt). Semantic hues appear only inside callouts, self-check validation, and chart comparison bars.

| Role | Light ("Archival Paper") | Dark ("Evening Ink") | Contrast Notes |
| --- | --- | --- | --- |
| `--bg` (primary reading ground) | `#FAF8F4` | `#121417` | Ground plane directly under prose (no outer card) |
| `--surface` (interactive controls, labs, dialogs) | `#FFFFFF` | `#1B1E23` | Distinct elevation step above ground |
| `--surface-alt` (sidebar, code blocks, table headers) | `#F2EFE9` | `#181B20` | Second neutral layer separating chrome from prose |
| `--border` (hairlines) | `#DFDAD0` | `#2C313A` | Subtle structural division |
| `--border-strong` (hover, focus frame) | `#B8B1A3` | `#434A57` | Control boundaries |
| `--text` (headings, primary labels) | `#18191B` | `#ECEAE4` | > 14:1 on `--bg` |
| `--text-secondary` (body prose) | `#2A2C30` | `#D7D4CC` | > 12:1 on `--bg` |
| `--text-muted` (metadata, captions, inactive nav) | `#59564E` | `#9CA3AE` | >= 5.8:1 on `--bg` and `--surface-alt` (WCAG AA) |
| `--accent` (links, active marker, progress, sliders) | `#1E4E8C` | `#7CB2F5` | >= 7.1:1 on `--bg` |
| `--accent-soft` | `#EAF1F9` | `rgba(124, 178, 245, 0.14)` | Selected states and note callouts |
| `--teal` (tip, correct answer, completed) | `#0F6E66` | `#4FD1C5` | >= 5.4:1 on `--bg` |
| `--amber` (warning, caution threshold) | `#8A4E04` | `#F6AD55` | >= 5.6:1 on `--bg` |
| `--red` (error, danger, wrong answer) | `#A3262A` | `#F87171` | >= 5.8:1 on `--bg` |
| `--purple` (important callout) | `#5B3899` | `#B794F4` | >= 6.4:1 on `--bg` |

## Typography System (Self-Hosted Offline Cyrillic + Latin)

- **Reading Serif (default prose & H1/H2/H3):** `Literata` (400, 400 italic, 600, 700). Chosen because it was engineered specifically for long-form screen reading with crisp Cyrillic proportions and warm editorial authority.
- **UI & Optional Sans Prose:** `IBM Plex Sans` (400, 500, 600). Chosen for technical neutrality, tabular clarity in navigation/tables/calculators, and strong Cyrillic legibility.
- **Code & Numeric Outputs:** `IBM Plex Mono` (400, 500). Used strictly for code, inline identifiers, and `tabular-nums` live calculator readouts, never as display costume.
- **Scale:** Fixed `rem` hierarchy (default `1rem` / `16px` UI, `1.0625rem` / `17px` prose, scalable via reader control S/M/L: `15.5px / 17px / 18.5px`).
- **Measure:** `65ch` default prose width, toggleable to `74ch` wide.
- **Dark-mode compensation:** Slight bump in body line-height (`+0.04`), tracking (`+0.006em`), and subtle heading softening to prevent halation.
- **Line breaks:** `text-wrap: balance` on headings, `text-wrap: pretty` on prose paragraphs.

## Layout, Elevation & Components

- **Flat monograph canvas:** Prose sits directly on `--bg` with zero wrapper card or drop shadow. Whitespace and typography separate sections.
- **Elevation declared once:** Hairline `1px` borders define interactive surfaces (labs, self-checks, code blocks, callouts, tables). Soft offset shadow appears only on floating overlays (settings popover, mobile drawer, `<dialog>` modals). Never stack border plus heavy shadow on cards.
- **Radii:** Small deliberate scale (`4px` inline code / focus targets, `8px` controls / inputs, `10px` lab / callout / code blocks, `12px` dialogs). No uniform pill-everything styling.
- **No colored left stripes:** Callouts use full `1px` semantic border + subtle surface tint + authored 18px inline SVG icon + clear title label.
- **No eyebrow pill badges:** Brand colophon `CS336 · CS329Z · CS146S` renders as plain quiet metadata text.
- **No Unicode glyph icons:** All UI icons (menu, search, settings, theme, check, close, zoom, chevron, download, note, callout markers) are authored inline SVGs with uniform `1.75px` stroke.
- **Native dialogs & controls:** `<dialog>` for Command Palette search and Zoom Lightbox; native `<button>` for actions; `<a href>` for navigation; `<input type="range">` and `<select>` for interactive labs.

## Intentionality Log (`antislop` R-31)

- **Why warm paper `#FAF8F4` and dark ink `#121417`:** Reduces eye strain during long reading sessions compared to stark `#FFFFFF` or saturated blue-black dark modes.
- **Why cobalt `#1E4E8C` / `#7CB2F5` as the single accent:** Echoes classic academic monographs and engineering references with strong WCAG AA contrast in both themes and zero purple-blue AI cliché.
- **Why `Literata` + `IBM Plex Sans` + `IBM Plex Mono`:** Separates long-form narrative (serif), structural UI/data (sans), and machine code/numbers (mono) with complete offline Cyrillic support.
- **Why remove the white outer card around prose:** Eliminates unnecessary nested boxes and gives figures, tables, and labs breathing room across a true reading canvas.
- **Why 4 interactive engineering labs + active-recall self-checks:** Lets a senior backend engineer test intuition directly on KV-cache sizing, agent error compounding, hybrid RRF fusion, and `pass@k` vs `pass^k` CI budgets without leaving the chapter.
- **Why hairline 2px top scroll progress bar:** Communicates exact reading position within long technical chapters without crowding the header.
- **Why no em dashes in UI copy:** Keeps reader chrome crisp, direct, and compliant with `antislop` R-02.
