# 🎬 BMS & District Screen Finder

<p align="center">
  <img src="icons/icon-128.png" alt="BMS Screen & Audi Finder Icon" width="96" height="96">
</p>

<p align="center">
  <strong>See exact Screen &amp; Auditorium (Audi) numbers directly on BookMyShow &amp; District show timings — before booking your ticket.</strong>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/Manifest-V3-4688F1?style=for-the-badge&logo=googlechrome&logoColor=white" alt="Manifest V3">
  <img src="https://img.shields.io/badge/BookMyShow-in.bookmyshow.com-F84464?style=for-the-badge" alt="BookMyShow">
  <img src="https://img.shields.io/badge/District-district.in-7C3AED?style=for-the-badge" alt="District">
  <img src="https://img.shields.io/badge/Zero%20Backend-100%25%20Local-16A34A?style=for-the-badge" alt="100% Local">
  <img src="https://img.shields.io/badge/License-MIT-blue?style=for-the-badge" alt="MIT License">
</p>

---

## Why This Exists

BookMyShow hides screen and auditorium numbers on the movie showtimes and seat-selection pages, only revealing them after you book your ticket. For cinephiles choosing between a flagship laser/Dolby Atmos screen and a smaller audi at the same multiplex, booking blind is frustrating.

**BMS Screen & Audi Finder** automatically fetches BookMyShow's official per-venue schedule data in your browser session and displays crisp **`Screen 1`**, **`Screen 2`**, **`Screen 6`**, **`Screen 7`** badges directly on every showtime pill — plus on the seat-layout page.

---

## ✨ Features

- **Inline Screen Badges on Show Timings**: Displays the exact screen/audi number right on top of every showtime pill on `/buytickets/` pages (including across `ReactVirtualized` scrolling).
- **Duplicate Showtime Disambiguation**: Accurately separates identical showtimes at the same theatre (e.g. two `08:00 AM · Infinity Vision 3D` shows running simultaneously in different screens).
- **Seat-Layout HUD & Toolbar Badge**: Automatically shows the active screen number in a collapsible Shadow DOM HUD and on the Chrome toolbar icon when you open `/seat-layout/...`.
- **Custom Notes & Shareable JSON Packs**: Click any screen badge to save personal cinephile notes (e.g. *"Best row: H–J, Dolby Atmos"*) and export/import JSON packs via the extension popup.
- **Built-in Payload Inspector**: Inspect live intercepted BookMyShow endpoints right inside the extension popup.
- **Privacy-First & Zero Backend**: Runs 100% locally in your browser. No external servers, no tracking, no analytics, and minimal permissions (`storage` + `https://*.bookmyshow.com/*`).

---

## 🧠 How It Works

```mermaid
flowchart LR
    A["Movie Showtimes Page<br/>(/buytickets/)"] --> B["Read visible venue cards<br/>(venueCode + dateCode)"]
    B --> C["Fetch BMS byvenue API<br/>(throttled & cached)"]
    C --> D["Match ScreenName to each pill<br/>(format + time + attribute order)"]
    D --> E["Render Screen badges<br/>directly on showtime pills"]
```

1. **MAIN-World Interceptor** ([`content/interceptor.js`](content/interceptor.js)) listens to `fetch`/`XHR` and SPA route changes on `*.bookmyshow.com`.
2. **Official Venue Schedule Fetcher** ([`content/content.js`](content/content.js)) queries BookMyShow's `/api/v3/mobile/showtimes/byvenue` endpoint (max 3 concurrent requests, cached per `venueCode + dateCode`) using your existing browser session.
3. **Parser & Pill Matcher** ([`content/parser.js`](content/parser.js)) extracts `ScreenName`, `SessionId`, `ShowTime`, and `Attributes` and matches them cleanly to every visible showtime pill.

---

## 🚀 Installation (Load Unpacked)

1. Clone or download this repository:
   ```bash
   git clone https://github.com/ZenDeveloper7/bms-screen-finder.git
   ```
2. Open Chrome and navigate to `chrome://extensions`.
3. Enable **Developer mode** (top-right toggle).
4. Click **Load unpacked** and select the cloned `bms-screen-finder` folder.
5. Visit [BookMyShow](https://in.bookmyshow.com/), open any movie's showtimes page, and watch the screen numbers appear on every showtime pill.

---

## 🧪 Development & Testing

Zero build step required — pure Manifest V3 JavaScript with Node's built-in test runner:

```bash
node --test tests/parser.test.js
```

### Project Structure

```text
bms-screen-finder/
├── manifest.json               # Chrome Extension Manifest V3 config
├── background/
│   └── service-worker.js       # Stateless MV3 badge & session-cache worker
├── content/
│   ├── interceptor.js          # MAIN-world fetch/XHR/SPA route listener
│   ├── parser.js               # Pure BMS API & DOM parser (unit-tested)
│   ├── content.js              # BookMyShow pill badges, 24h cache & HUD
│   └── district.js             # District.in pill badges, 24h cache & exact sid matcher
├── popup/
│   ├── popup.html              # 3-tab extension popup UI
│   ├── popup.css               # Cinema-dark popup styling
│   └── popup.js                # Saved rules, JSON import/export, Inspector
├── icons/
│   ├── icon-16.png
│   ├── icon-48.png
│   └── icon-128.png
└── tests/
    └── parser.test.js          # Unit tests for live BMS payloads
```

---

## ⚠️ Disclaimer

This is an independent, unofficial open-source project and is **not** affiliated with, endorsed by, or connected to BookMyShow (Bigtree Entertainment Pvt. Ltd.). BookMyShow's internal APIs and markup may change at any time.

## 📄 License

Licensed under the [MIT License](LICENSE).
