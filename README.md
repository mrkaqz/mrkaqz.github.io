# mrkaqz.github.io

Personal site hosted on GitHub Pages at **[ronnarong.dev](https://www.ronnarong.dev)**.

## Projects

| Project | Description | Stack |
|---------|-------------|-------|
| [Simple Downlink](/downlink/) | Timing tool for satellite downlink command sequences. Generates precise HIGH/LOW signals with audio feedback. | PWA · v4.14 |
| [Queue](https://github.com/mrkaqz/queue) | Lightweight, self-hosted queue management system for small businesses (clinics, shops, service counters). TV display, operator panel, PWA push notifications & voice announcements. | Python · Docker · PWA · v2.5.4 |
| [Read Screen](https://github.com/mrkaqz/readscreen) | Windows OCR utility that captures live directional drilling surveys (Depth, Inc, Az) from the Rig Floor Console and exports to CSV. | Python · v1.6 |
| [LAS Analyzer](/las-analyzer/) | Browser-based tool for analyzing MWD/RSS drilling data from LAS 2.0 files. Drag-and-drop upload, outlier filtering, and interactive crossplot charts. | HTML · v2.1.1 |
| [Shock & Vibration Check](/snv/) | Checks shock, vibration and stick/slip in a time-based LAS file against per-tool limits. Shows which BHA tools are out of spec and how much limit is left, with a depth range filter and charts. | HTML · LAS 2.0 |
| [Landing Projection](/landing/) | Browser-based Minimum Curvature calculator for directional drilling surveys. Three-station output, live TD slider, dogleg severity indicators & dual units. | HTML · v1.1 |
| [DMAG Survey Filter](/dmag/) | Filters DMAG survey text files by station status. Drops rejected surveys, previews the result, and downloads the kept rows unchanged. Runs entirely in the browser. | HTML |
| [drillingDB](https://github.com/mrkaqz/drillingDB) | Local-network web app that digitises directional drilling motor output tracking. Batch import, cross-well analytics, BHA library & Excel export. | Python · FastAPI · v1.3 |
| [Question Viewer](/question/) | Browser-based viewer for e-learning quiz exports. Load a local `questionData.js.download` file to browse all questions with correct answers highlighted. Supports multiple choice, ordering, and drag-and-drop types with live search. | HTML · v2.0 |

## Structure

```
mrkaqz.github.io/
├── index.html        # Landing page
├── dmag/             # DMAG survey filter
├── downlink/         # Simple Downlink app
├── landing/          # Directional Drilling Landing Projection tool
├── las-analyzer/     # LAS file analyzer
├── question/         # Question Viewer app
├── snv/              # Shock & vibration limit check
└── CNAME             # Custom domain config
```

## Deploy

Pushes to `main` deploy automatically via GitHub Pages. No build step required.
