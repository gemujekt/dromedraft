# Measure the accuracy

Two measurements show how well the recognition gets diagrams back from pictures. Both use drawn pictures with known content: shapes, labels, colors, connections with direction and text, areas.

| Measurement | Pictures | Command |
|---|---|---|
| Random scenes | as many as you like, nine kinds, created from a seed | `node tools/accuracy-bench.mjs` |
| Architecture pictures | eight diagrams in ten common styles | `node tools/scenes.mjs`, then `node tools/scene-bench.mjs` |

The server has to run (`python3 serve.py`). Use `--base` for another address.

## Random scenes

```bash
node tools/accuracy-bench.mjs --n 200 --jobs 4
node tools/accuracy-bench.mjs --family org,dense --n 60
node tools/accuracy-bench.mjs --out before.json
node tools/accuracy-bench.mjs --baseline before.json
```

| Option | Meaning |
|---|---|
| `--n`, `--seed` | number of scenes and seed |
| `--family` | only certain kinds: `flow`, `layers`, `c4`, `org`, `swim`, `dense`, `dark`, `slide`, `uml` |
| `--ocr 0` | without text recognition |
| `--capture border`, `page`, `grid`, `small` | additional capture conditions: window border, gray canvas, drawing grid, picture scaled down |
| `--only 17,42` | single scenes |
| `--jobs` | number of browsers side by side |
| `--out`, `--baseline`, `--tolerance` | save the result, compare with a saved one, allowed deviation in percentage points |

The command ends with 1 when the found shapes, connections or labels drop by more than the tolerance compared to the baseline, and with 2 on an error.

A scene only depends on its seed and number. The same seed and the same code give the same counts. Single scenes can be viewed in the browser: `accuracy-bench.html?only=17`.

The labels of the scenes are partly German, because the text recognition reads German and English and has to cope with umlauts.

## Architecture pictures

```bash
node tools/scenes.mjs --out tools/scratch/scenes --set a
node tools/scene-bench.mjs --dir tools/scratch/scenes --jobs 4
```

`diagram-scenes.js` describes eight diagrams and ten styles, among them C4, cloud icons, whiteboard, Mermaid, UML and a dark theme. Set `a` is for work on the recognition. Set `b` checks whether a change also helps with diagrams it was not made for. `--png FOLDER` stores source and result side by side.

## Figures

A shape counts as found when its area matches a shape in the result by at least 45% (intersection over union).

| Figure | Meaning |
|---|---|
| Nodes | found shapes in relation to all shapes |
| Shape | correct type of shape |
| Label, Exact | similarity of the label, share of labels without an error |
| Color | fill and border are right |
| E-Prec, E-Rec, E-F1 | correct connections in the result, found connections, mean of both |
| Direction | arrow ends are right |
| E-Text | label of the connection found |
| Containers | found areas |
| Extra/sc., Unbound/sc. | surplus objects and unattached connections per scene |
| Effort/sc. | estimated corrections per scene |

## Limits of the measurement

- The pictures are drawn, they are not screenshots of other programs. Antialiasing and fonts come from the browser of the computer, so values can only be compared exactly on the same computer.
- Labels of connections count as found when the text is close to the expected position.
