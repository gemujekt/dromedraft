<div align="center">

<picture><source media="(prefers-color-scheme: dark)" srcset="docs/brand/mark-dark.svg"><img src="docs/brand/mark-light.svg" alt="" width="110"></picture>

# Dromedraft

### Turn a picture of a diagram into a diagram you can edit.<br>Capture it, check the result, keep working in draw.io.

[![Tests](https://github.com/gemujekt/dromedraft/actions/workflows/pages.yml/badge.svg?branch=main)](https://github.com/gemujekt/dromedraft/actions/workflows/pages.yml)
[![Release](https://img.shields.io/github/v/release/gemujekt/dromedraft?label=release&color=245846)](https://github.com/gemujekt/dromedraft/releases/latest)
[![License: Apache 2.0](https://img.shields.io/badge/license-Apache_2.0-245846.svg)](LICENSE)

**[Open Dromedraft in your browser](https://gemujekt.github.io/dromedraft/?lang=en)** &nbsp;|&nbsp; [Download](https://github.com/gemujekt/dromedraft/releases/latest/download/dromedraft.html) &nbsp;|&nbsp; [First steps](docs/GETTING-STARTED.md) &nbsp;|&nbsp; [User guide](https://gemujekt.github.io/dromedraft/manual.html)

<br>

<a href="https://gemujekt.github.io/dromedraft/?lang=en"><img src="docs/images/tour.gif" alt="Animated tour: a window is captured and cropped, the recognition finds shapes, connectors and labels, the result is checked, inserted and ready to open in draw.io" width="900"></a>

<sub>Made for Chrome and Edge, works in Firefox and Safari with a few limits. Runs offline, without account or server. In German and English.</sub>

</div>

## Start in a minute

| Way | How |
|---|---|
| **In the browser** | Open [gemujekt.github.io/dromedraft](https://gemujekt.github.io/dromedraft/?lang=en) and click **Try the example image**. Your pictures stay on your computer. |
| **As one file** | Download [`dromedraft.html`](https://github.com/gemujekt/dromedraft/releases/latest/download/dromedraft.html) (29 MB) and open it in Chrome or Edge. It works without a network. |
| **As an app** | Open the browser version in Chrome or Edge and choose **Install** in the address bar. After the first start it also works offline. |
| **From source** | `git clone https://github.com/gemujekt/dromedraft.git`, then `python3 serve.py --open`. Python 3 is enough, there is nothing to install. |

New here? [First steps](docs/GETTING-STARTED.md) takes you from a screenshot to a finished diagram.

## From a picture to a diagram

<table>
<tr>
<td width="33%" valign="top">

**1. Capture**

Pick a window, a tab or the screen and crop the part you need. Images, SVG, PDF, PowerPoint and `.drawio` files work too.

</td>
<td width="33%" valign="top">

**2. Check**

Compare picture and result. Switch parts off, correct a label, attach an arrow to the right box.

</td>
<td width="33%" valign="top">

**3. Keep working**

Open the result in draw.io with one click. Or save it as `.drawio`, or export PNG and SVG that stay editable.

</td>
</tr>
</table>

### You check before anything is inserted

Every object has a confidence, and uncertain ones come first. Correct a label, turn an arrow around, lay the result over the picture.

<p align="center"><img src="docs/images/correct.gif" alt="Animation of the check: a label is corrected, a connector is turned around, and the result is laid over the picture" width="900"></p>

### No picture? Write it down

Arrows, Mermaid, C4, lists and tables become a diagram with an automatic layout.

<p align="center"><img src="docs/images/text.gif" alt="Animation: five lines of text with arrows become a diagram with six shapes and five connectors" width="900"></p>

## What it reads

<table>
<tr>
<td align="center" width="33%"><img src="docs/images/c4-model.png" alt="C4 model, picture above, recognized diagram below"><br><b>C4 models</b><br><sub>boxes, boundaries, relations</sub></td>
<td align="center" width="33%"><img src="docs/images/cloud-architecture.png" alt="Cloud architecture with icons, picture above, recognized diagram below"><br><b>Cloud architecture</b><br><sub>icons stay movable pictures</sub></td>
<td align="center" width="33%"><img src="docs/images/whiteboard.png" alt="Diagram in whiteboard style, picture above, recognized diagram below"><br><b>Whiteboard style</b><br><sub>rough lines become clean shapes</sub></td>
</tr>
<tr>
<td align="center"><img src="docs/images/flowchart.png" alt="Flowchart with decisions, picture above, recognized diagram below"><br><b>Flowcharts</b><br><sub>decisions, loops, curved connectors</sub></td>
<td align="center"><img src="docs/images/dark-theme.png" alt="Diagram on a dark background, picture above, recognized diagram below"><br><b>Dark screenshots</b><br><sub>colors stay as they are</sub></td>
<td align="center"><img src="docs/images/plain-text.png" alt="Mermaid text above, generated diagram below"><br><b>Plain text</b><br><sub>Mermaid, C4, arrows, lists, tables</sub></td>
</tr>
</table>

<p align="center"><sub>Picture above, uncorrected result below. The pictures are drawn by <a href="tools/scenes.mjs">tools/scenes.mjs</a>.</sub></p>

## How it works

Dromedraft measures what is in the picture: surfaces, lines, arrow heads and lettering. Fixed rules turn the measurements into shapes, connectors and labels. The same picture gives the same result in every browser.

<table>
<tr>
<td width="50%" valign="top"><img src="docs/images/step-text.png" alt="Example picture with a frame around every label"><br><b>1. Read the text</b><br>Tesseract reads German and English, first in the whole picture, then again inside each shape (dashed) where a label is still missing.</td>
<td width="50%" valign="top"><img src="docs/images/step-shapes.png" alt="Example picture with a blue outline around every shape"><br><b>2. Find the shapes</b><br>Closed outlines and surfaces of one color become shapes with their type, fill, border and corner radius. Large ones that hold others become areas.</td>
</tr>
<tr>
<td valign="top"><img src="docs/images/step-connections.png" alt="Example picture with every connector traced in green"><br><b>3. Trace the connectors</b><br>Lines are followed from shape to shape, through crossings, dashes and labels. The arrow heads give the direction.</td>
<td valign="top"><img src="docs/images/step-result.png" alt="The resulting diagram with a confidence for every shape"><br><b>4. Rate the result</b><br>Every object gets a confidence, and the result is compared with the picture. What is uncertain comes first in the check.</td>
</tr>
</table>

Measured on 40 drawn architecture diagrams in ten styles, without corrections: more than **99 %** of the shapes, **98 %** of the areas around them and **97 %** of the connections are found, **94 %** of the connections also have the right direction. **96 %** of the labels are free of errors. These pictures also helped to tune the rules, so new ones can come out a little lower. [Measure it yourself](test/accuracy/README.md).

Clear screenshots work best. Photos, sketches on paper and data charts are not the goal, they can be inserted as a picture. More about the modules and measurements: [DEVELOPMENT.md](docs/DEVELOPMENT.md#how-the-recognition-works).

## Your diagrams stay with you

Recognition and text recognition (German and English) run in your browser. The app makes no outside connection on its own. Only when you choose **Open in draw.io**, draw.io opens in a new tab and receives the diagram once. [How the handover works](docs/DEVELOPMENT.md#privacy-model)

## Documentation

| You want to | Page |
|---|---|
| Make your first diagram, step by step | [First steps](docs/GETTING-STARTED.md) |
| Look up a function, a notation or a problem | [User guide](https://gemujekt.github.io/dromedraft/manual.html), also [in German](https://gemujekt.github.io/dromedraft/anleitung.html) |
| Run it on your own web space or server | [Hosting](deploy/README.md) |
| Understand the recognition and the code | [DEVELOPMENT.md](docs/DEVELOPMENT.md) |
| Report a problem or contribute | [CONTRIBUTING.md](docs/CONTRIBUTING.md) and [SECURITY.md](docs/SECURITY.md) |

## For developers and operators

| Folder | Content |
|---|---|
| [`app/`](app) | The application: pages, styles, modules and text recognition |
| [`docs/`](docs) | First steps, technical documentation, contributing, security |
| [`deploy/`](deploy) | Guide and templates for your own server |
| [`test/`](test) | Tests, reference pictures and measurements |
| [`tools/`](tools) | Building the packages, running the tests, start scripts |

`python3 serve.py --open` starts the app from the source.

<details>
<summary><b>Build the single file version</b></summary>

<br>

```bash
python3 tools/build_single.py   # writes dist-html/dromedraft.html
```

</details>

<details>
<summary><b>Run the tests</b></summary>

<br>

You need Node.js 22 or newer and Chrome. Keep the server running and use its port:

```bash
node tools/headless-test.mjs all --base http://localhost:8017
node tools/e2e.mjs --base http://localhost:8017
node tools/e2e.mjs --file dist-html/dromedraft.html
```

The first command checks the parts and ten reference pictures, the others use the app and the single file version with mouse and keyboard.

</details>

<details>
<summary><b>Put it online</b></summary>

<br>

The app is a static website. It needs HTTPS, but no database and no program on the server.

**GitHub Pages:** fork or push this repository, then choose **Settings > Pages > Source: GitHub Actions**. From then on every change on `main` is tested and published by the workflow `.github/workflows/pages.yml`.

**Web hosting with Apache:** download `Dromedraft-Web-….zip` from the [latest release](https://github.com/gemujekt/dromedraft/releases/latest) and upload the content of the folder `website`, including the hidden file `.htaccess`. Or build it with your own address for link previews:

```bash
python3 tools/build_web.py --url https://www.example.org/dromedraft/
```

Links to your legal notice and privacy policy go into `dromedraft.config.json`. With `?lang=en` at the end of the address the app opens in English.

</details>

<details>
<summary><b>Host it for your team</b></summary>

<br>

The app consists of static files. [`deploy/`](deploy/README.md) explains the setup and has templates for Apache, nginx, Docker, Azure Static Web Apps and IIS. One setting changes the draw.io address or turns the handover off.

</details>

<details>
<summary><b>Verify your download</b></summary>

<br>

Every release is built by GitHub Actions from the tagged source. It comes with checksums and a signed record of its origin.

```bash
sha256sum --ignore-missing -c SHA256SUMS-*.txt
gh attestation verify dromedraft.html --repo gemujekt/dromedraft
```

</details>

<details>
<summary><b>What is in the box</b></summary>

<br>

- Shapes: rectangles, rounded boxes, diamonds, ellipses, cylinders, clouds, hexagons, persons and free outlines
- Connectors with direction, bends, dash pattern and label, attached to their shapes
- Areas and frames as objects of their own
- Import of images, SVG, PDF, PowerPoint, HTML and draw.io files, including PNG and SVG exports from draw.io
- Text notations: Mermaid flowcharts and mind maps, C4, arrows, edge lists, outlines and step lists
- Interface and manual in German and English
- Undo, automatic backup in the browser, light and dark theme, installable as an app

Changes by version: [CHANGELOG.md](CHANGELOG.md)

</details>

## Join in

Diagrams that come out wrong help most. [Open an issue](https://github.com/gemujekt/dromedraft/issues/new/choose) with a picture you are allowed to share and say what you expected. You can write in English or German. [CONTRIBUTING.md](docs/CONTRIBUTING.md) explains setup, checks and rules, [DEVELOPMENT.md](docs/DEVELOPMENT.md) the inner workings. Everyone is expected to follow the [code of conduct](docs/CODE_OF_CONDUCT.md). Please report security problems privately, see [SECURITY.md](docs/SECURITY.md).

Dromedraft is free software under the [Apache License 2.0](LICENSE). Third-party components are listed in [THIRD_PARTY_LICENSES.txt](THIRD_PARTY_LICENSES.txt). This software is based in part on the work of the Independent JPEG Group.

Dromedraft is an independent project. It is not affiliated with or endorsed by draw.io, diagrams.net, Microsoft or Amazon Web Services. Product names belong to their owners.
