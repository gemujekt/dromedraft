# Contributing

Issues and pull requests are welcome in English or German. German is the original language of the app, English is translated from it. Code, comments and documentation in this repository are in English. Structure, recognition and release process are described in [DEVELOPMENT.md](DEVELOPMENT.md). Please follow the [code of conduct](CODE_OF_CONDUCT.md).

## Report a diagram that comes out wrong

This helps most. Attach the picture and say what you expected. Only use pictures you are allowed to publish, and remove confidential names first. If you cannot share the original, redraw the part that fails.

## Set up

You need Python 3 and Chrome or Edge. The automated checks also need Node.js 22 or newer. There is nothing to install.

```bash
python3 serve.py --open
```

## Check your change

With the server running:

```bash
node tools/headless-test.mjs all --base http://localhost:8017
node tools/e2e.mjs --base http://localhost:8017
python3 tools/build_release.py --check
```

If you added, removed or changed files the app loads, run `python3 tools/build_release.py --sync` first. It updates the generated block in `app/sw.js`.

Changes to the recognition also need a look at the numbers. [test/accuracy/README.md](../test/accuracy/README.md) explains how to measure before and after:

```bash
node tools/accuracy-bench.mjs --jobs 4 --out before.json
node tools/accuracy-bench.mjs --jobs 4 --baseline before.json
```

The pictures in the README and the manual come from the app itself. After changes to the recognition or the interface, run `node tools/readme-images.mjs`, `node tools/readme-animations.mjs` and `node tools/manual-images.mjs` with the server on port 8018. The animations need Python with Pillow.

## Code

- Plain JavaScript modules without a build step or package manager. Please do not add runtime dependencies without discussing them first.
- The recognition must stay general. No coordinates, colors or texts taken from single pictures.
- Everything runs in the browser. Do not add calls to outside services.
- Add a test to `test/test.html` when you change behavior.

## Texts

- Write new texts of the interface in German, inside `tr('…')` or `` tr`… ${value} …` ``, and add the English text to `app/js/lang/en.js`. The German text is the key.
- Texts of the manual go into `app/anleitung.html`, their translation into `docs/manual/en.json`. Then run `python3 tools/build_english.py`, which writes `app/manual.html`.
- `python3 tools/build_release.py --check` names every text without a translation. If your German is rusty, write the English text and say so in the pull request.

## Third-party material

Add code, icons, fonts or pictures only if their license allows it. Name the source in the pull request and add the license to `THIRD_PARTY_LICENSES.txt`.

## License of contributions

Contributions are accepted under the Apache License 2.0, as described in section 5 of the [license](../LICENSE). Make sure you hold the rights. If you write code as part of your job, check with your employer first.
