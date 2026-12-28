# Technical documentation

Structure, recognition, tests and packages of Dromedraft. The [user guide](https://gemujekt.github.io/dromedraft/manual.html) explains how to use it, [deploy/](../deploy/README.md) how to host it.

- [Overview](#overview)
- [Project structure](#project-structure)
- [How the recognition works](#how-the-recognition-works)
- [Accuracy](#accuracy)
- [Import and text](#import-and-text)
- [Languages](#languages)
- [Privacy model](#privacy-model)
- [Tests](#tests)
- [Building the packages](#building-the-packages)
- [Limits](#limits)

## Overview

Dromedraft is a web application without a backend. It turns pictures, files and text into editable draw.io diagrams. Image analysis, text recognition and imports run in the browser. The code consists of JavaScript modules without a build step and without runtime dependencies, except Tesseract.js in `app/vendor/`.

| Form | Start | Notes |
|---|---|---|
| Server version | `python3 serve.py --open` or the start script | Port 8017, reachable only on your own computer, sets all security headers |
| Single file | Double click `dromedraft.html` | All modules and the text recognition are embedded (about 29 MB), runs from `file://` in Chrome and Edge |
| Website | `python3 tools/build_web.py`, upload the folder `dist-web/website` | For web hosting with Apache (`.htaccess` included) and GitHub Pages, the security policy is also part of the pages |
| Installed app | From the server version or the website | A service worker keeps the application and the text recognition (about 23 MB), starts without a network |

Screen capture needs a secure context, which means `localhost` or HTTPS.

## Project structure

| Path | Purpose |
|---|---|
| `app/index.html`, `app/css/app.css` | Interface and design tokens (light and dark) |
| `app/js/app.js` | Wiring: capture, dialogs, check, files, shortcuts, export |
| `app/js/capture.js` | Still image from `getDisplayMedia`, crop view |
| `app/js/img2shapes.js` | Sequence of the recognition, from the picture to shapes, connections and texts |
| `app/js/recognition/` | Parts of the recognition, see below |
| `app/js/recognition-model.js` | Confidence of each object, measures of the structure, warnings, choice of scope |
| `app/js/recognition-review.js` | Outlines over the picture, corrections, checked result |
| `app/js/ocr.js` | Text recognition with Tesseract (German, English) |
| `app/js/refine.js` | Aligning and evening out in the profile Tidy |
| `app/js/diagram-model.js`, `app/js/diagram-view.js` | Current diagram, drawing as SVG, zoom, undo |
| `app/js/mxutil.js` | Build, merge and pack mxGraph XML, read embedded XML from PNG and SVG |
| `app/js/drawio.js` | Handover to draw.io in a new tab |
| `app/js/text2diagram.js` | Text notations and automatic layout |
| `app/js/svg2diagram.js`, `app/js/pptx2diagram.js`, `app/js/pdf2diagram.js`, `app/js/html2diagram.js`, `app/js/zip.js` | Structured imports |
| `app/js/i18n.js`, `app/js/lang/en.js` | Languages of the interface, see [Languages](#languages) |
| `app/js/storage.js` | Automatic backup (IndexedDB), settings, configuration file |
| `app/anleitung.html`, `app/manual.html`, `docs/manual/en.json` | Manual in German and English, translation table |
| `docs/GETTING-STARTED.md` | First steps |
| `serve.py`, `tools/build_release.py`, `tools/build_single.py`, `tools/build_web.py`, `tools/build_english.py` | Local server, checks and packages, single file, website, English version |
| `.github/workflows/` | Tests, publication on GitHub Pages, releases |
| `test/test.html`, `test/reference-test.html`, `test/accuracy-bench.html`, `test/`, `tools/` | Tests, reference pictures, measurements, tools |
| `deploy/` | Instructions and templates for your own server |

## How the recognition works

The recognition measures surfaces, lines, arrow heads and lettering. It uses fixed rules and is repeatable: the same picture with the same settings gives the same result in every browser. There are no rules for single pictures, colors, texts or kinds of diagrams. The manual shows the [steps with pictures](https://gemujekt.github.io/dromedraft/manual.html#erkennung).

```mermaid
flowchart LR
  A[Picture] --> B[Prepare]
  B --> C[Read texts]
  C --> D[Find shapes]
  D --> E[Trace connections]
  E --> F[Rate]
  F --> G[Check]
  D -. label of each shape .-> C
```

### 1. Prepare

- `recognition/capture-frame.js` finds the color of the page and hides window borders, canvas and drawing grid. Coordinates stay as they are.
- `recognition/symbols.js` separates icons and dashed frames. Icons later become movable pictures with a caption.
- `recognition/areas.js` finds surfaces and frames that contain other shapes, and stick figures.
- Large captures and those with a high pixel density are reduced, so that all thresholds apply. `recognition/resample.js` does this itself: browsers scale differently, and a single gray level can already flip a thin line.

### 2. Read texts

- `ocr.js` reads the whole picture twice, once for scattered short texts and once with layout analysis. Overlapping finds are merged by position and reading confidence.
- `recognition/glyphs.js` recognizes unread lettering by the geometry of its letters, so it is not taken for lines.
- `recognition/shape-ocr.js` reads every shape again, enlarged, if it contains lettering that the first run does not explain with certainty. If the capture has more pixels than the working copy, small lettering is read from the capture.

### 3. Find shapes

Two ways supply candidates:

1. **Outlines:** color distance to the background, Otsu threshold, connected parts. Every large enclosed interior becomes a shape. That is why arrows touching a box do no harm.
2. **Surfaces:** regions of the same color across the whole picture. This finds cards and fields that hardly stand out from the background. Free outlines are kept as contours.

`recognition/node-probe.js` determines the type from the inside out: rectangle, ellipse, diamond or cylinder, also person, cloud, hexagon and parallelogram. Fill, border, line width, corner radius and font size are measured. `recognition/strokes.js` measures the color and width of thin lines and the color of lettering, even when the capture has blurred them.

### 4. Trace connections

- `recognition/tracer.js` follows straight segments in their direction, through crossings, dash patterns and labels, up to a shape. Segments are chained at corners and branches.
- `recognition/skeleton.js` splits branched lines, for example in organization charts, into single relations.
- `recognition/arrowheads.js` compares every line end with drawn patterns of the draw.io arrow heads. This gives type and direction.
- `recognition/evidence.js`, `stroke-graph.js`, `connectors.js` and `reconstruct.js` keep measurement and interpretation apart. If an outline can be read as an area or as single lines, both readings stay available in the check.

### 5. Rate

- `recognition-model.js` calculates a confidence between 0 and 1 for every object. A closed outline, a fill and a readable label raise it. For connections a continuous course, an arrow head and a label count. How certainly the text was read is kept apart (`labelConfidence`), calibrated with 150 drawn scenes. The lower value is shown, and below 0.62 an object counts as uncertain. Only the object itself decides whether it is preselected: a badly read text does not remove a well measured shape.
- There are also measures for the whole diagram: attached connections, coherence, arrow coverage. They lead to the warnings and to the choice under *Scope*.
- `recognition/fidelity.js` compares the drawn result with the picture by area, contour, distribution and color. This is the *visual match*.

### Result of the recognition

`imageToShapes(canvas, options)` returns:

| Field | Content |
|---|---|
| `cells` | mxGraph cells as XML |
| `scene.objects` | Shapes, connections, lines and texts with their position in the picture and in the result, confidence and evidence |
| `scene.hypotheses` | Choices under *Scope* |
| `quality` | Overall value, measures of the structure, warnings |
| `stats` | Counts of the run |

Corrections in the check do not change this result. They are stored separately and applied on insertion, including positions, source, target and direction.

### Adding your own parts

All modules in `app/js/recognition/` are functions on plain arrays and can be tested without a browser window. A new rule needs a test with a drawn picture in `test/test.html`. After that the measurements show whether it also helps with pictures it was not made for.

## Accuracy

Measured with version 1.0.0 on drawn pictures with known content, result without corrections, text recognition on:

| Share that is right | 40 architecture pictures, ten styles | 200 random scenes, nine kinds |
|---|---|---|
| Shapes found | 99.5 % | 99.9 % |
| Areas found | 98.3 % | 92.9 % |
| Connections found | 96.6 % | 97.2 % |
| Connections with the right direction | 94.1 % | 92.9 % |
| Labels without errors | 96.2 % | 97.8 % |

Measured under Linux with substitute fonts. The 40 architecture pictures are set `b`. Rules for areas and arrow direction were also tuned with it, so new pictures can come out a little lower. For comparison, 72 random scenes that no rule was tuned with (`--seed 31`): shapes 100 %, areas 96.2 %, connections 96.5 %, direction 91.9 %, labels 98.1 %. The numbers apply to clean pictures. Small or blurred ones are below. [test/accuracy/README.md](../test/accuracy/README.md) (German) describes how to measure.

## Import and text

**Structured files** (SVG, PowerPoint, PDF, HTML) are read directly, without image recognition. SVG is only taken over directly if at least 45 % of its graphic elements are readable, otherwise the dialog offers image recognition. draw.io files and exports with an embedded diagram are taken over unchanged.

**Text** is recognized by `text2diagram.js` itself as arrow notation, Mermaid flowchart, C4 model, edge list, outline, mind map or list of steps. The [syntax reference](https://gemujekt.github.io/dromedraft/manual.html#text-referenz) lists all notations. Labels are escaped, imported texts cannot inject markup.

Every insertion is added to the diagram as a group. The diagram is always a complete mxfile.

## Languages

German is the source language, English the translation. The application starts in German. The browser remembers the choice (`dromedraft.language`), `?lang=en` in the address takes precedence.

**Interface.** The German text in the code is also the key: `tr('Speichern')`, or with values `` tr`Als Download gespeichert (${name}).` ``. The English texts are in `app/js/lang/en.js`. If one is missing, the German text appears. `translatePage()` translates the fixed texts of `app/index.html`. A change applies at once and without reloading, diagram and history are kept. Whatever has to be drawn again registers with `onLanguageChange()`. Texts that are set once and shown later are marked with `msg()`.

**Manual.** `tools/build_english.py` creates `app/manual.html` from `app/anleitung.html` and the table `docs/manual/en.json`. Structure, design and script are therefore always the same, `app/manual.html` is never edited by hand.

`python3 tools/build_release.py --check` reports texts without a translation, unused entries and an outdated `app/manual.html`. The scenario `language` in `tools/e2e.mjs` uses the application in English and looks for German leftovers in every view.

## Privacy model

- **One capture per click.** The browser shows its picker, the app takes one still image and ends the sharing at once.
- **No processing on a server.** Image analysis, text recognition, imports and exports run in the tab. There is no telemetry.
- **Handover to draw.io.** The app does not embed draw.io and ships neither code nor icons or logos of it. *Open in draw.io* opens `app.diagrams.net` in a new tab and hands the diagram over once by `postMessage` (client mode `client=1`). It goes only to this tab and its origin and appears neither in the address nor in the history.
- **Configuration.** The optional file `dromedraft.config.json` next to `app/index.html` sets another draw.io address with `drawioUrl`, `false` hides the handover. `imprintUrl` and `privacyUrl` link the legal notice and the privacy policy. Template: `dromedraft.config.example.json`.
- **Storage.** Automatic backup in the IndexedDB of the browser. Files are written with the File System Access API, otherwise as a download.
- **Import limits.** Files up to 150 MB, pictures are reduced to 8192 pixels and 40 megapixels. Unpacked content is limited to 200 MB.
- **Server.** `serve.py` sets a Content-Security-Policy with hashes of the inline scripts, `nosniff`, Referrer-Policy, Permissions-Policy and Cross-Origin-Opener-Policy. The handover to draw.io needs `same-origin-allow-popups` there. `python3 tools/build_release.py --csp --headers` prints the headers for your own web server.

## Tests

Node.js 22 or newer and Chrome are enough. The server has to run, `--base` names its address.

```bash
node tools/headless-test.mjs all --base http://localhost:8017
node tools/e2e.mjs --base http://localhost:8017
node tools/e2e.mjs --file dist-html/dromedraft.html
node tools/csp-probe.mjs --base http://localhost:8017
node tools/smoke-single.mjs
```

Check the website before uploading with a server that behaves like GitHub Pages:

```bash
python3 tools/build_web.py
python3 tools/static-site.py dist-web/website 8020 /dromedraft/
node tools/e2e.mjs --base http://localhost:8020/dromedraft
```

| Test | Checks |
|---|---|
| `test/test.html` | Single parts: recognition of drawn pictures (also scaled, rotated, inverted), text recognition, notations, imports, limits, dialogs, export, handover, structure of the packages |
| `test/reference-test.html` | Ten reference pictures with known content, for architecture pictures the named shapes and connections have to be right |
| `tools/e2e.mjs` | The application from the outside with mouse and keyboard: capture, crop, check, correct, insert, save, export, hand over, all file formats, manual and window sizes in both languages, with `--file` also the single file |
| `tools/csp-probe.mjs` | Violations of the Content-Security-Policy |
| `tools/smoke-single.mjs` | The single file from `file://` |

Some tests in `test/test.html` draw their pictures with the fonts of the computer. On Linux they need fonts with the metrics of Arial and Courier New, for example Liberation.

The core sequence has also been played through in Firefox 162 and with WebKit 27.2, the engine of Safari. The reference pictures give the same result there as in Chrome.

`tools/reference-images.mjs` draws the reference pictures. `python3 tools/build_release.py --verify` runs all tests against the packed result.

## Building the packages

```bash
python3 tools/build_release.py --bump X.Y.Z   # set the version everywhere
python3 tools/build_release.py --sync         # file list and identifier in sw.js
python3 tools/build_release.py --check        # check consistency
python3 tools/build_release.py --verify       # build the packages and test them packed
```

Every version needs a section in [CHANGELOG.md](../CHANGELOG.md). The result is in `dist/`: server package, HTML package, web package and checksums. Every package contains `RELEASE.json` with version, file sizes and SHA-256 values.

On GitHub, start **Actions > Release > Run workflow** on `main`: `.github/workflows/release.yml` builds and tests the packages and prepares the release as a draft. Publishing the draft sets the tag, such as `v1.0.0`.

After changes to the interface or the recognition these tools renew the pictures (server on port 8018). The animations also need Pillow for Python:

```bash
node tools/manual-images.mjs
node tools/readme-images.mjs
node tools/readme-animations.mjs
```

## Limits

- Clear screenshots of diagrams work best. Photos, sketches on paper and data charts are not the goal, *Insert as image* is there for them.
- The text recognition reads contents, not the font file. Rare names and very small letters can contain errors.
- The PDF import reads common vector, line and text commands. Capture scanned pages as a picture.
- The diagram view is for checking. Free editing happens in draw.io, changes come back only through the saved file.
- Single tabs can only be captured in Chrome and Edge. Firefox and Safari save to the download folder.
