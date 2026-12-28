# First steps

[Back to the overview](../README.md) | [User guide](https://gemujekt.github.io/dromedraft/manual.html)

This guide takes you from a picture of a diagram to one you can edit. Each step says what you should see.

<img src="images/tour.gif" alt="The whole way: capture, crop, check, insert, open in draw.io" width="900">

## 1. Open Dromedraft

Open <https://gemujekt.github.io/dromedraft/?lang=en> in Chrome or Edge. Or [download `dromedraft.html`](https://github.com/gemujekt/dromedraft/releases/latest/download/dromedraft.html) and open the file, it works without a network. The downloaded file starts in German, switch to **EN** with the globe at the top right.

**You see** the button **Capture window / tab** on the left and three short hints in the middle. If you only want to look around, click **Try the example image** and continue with step 4.

## 2. Capture and crop

1. Click **Capture window / tab** and choose the window that shows your diagram. The browser asks for permission, Dromedraft takes one still image and ends the sharing at once.
2. Drag a frame around the diagram. Leave a little space around it.
3. Click **Use selection** or press Enter.

<img src="images/guide-crop.png" alt="Crop view with a frame around the diagram" width="900">

You already have a file? Drop it on the window or choose **Open…**. Images, SVG, PDF, PowerPoint and `.drawio` files work. An image from the clipboard is pasted with Ctrl+V or Cmd+V.

## 3. Convert to shapes

Keep the settings and click **Convert to shapes**.

<img src="images/guide-convert.png" alt="Dialog with the captured part and the button Convert to shapes" width="900">

**You see** the steps of the recognition, then the check opens.

## 4. Check the result

At the top is your picture with an outline around everything that was found, below it the result. The list on the right shows all objects. Look at **Please check** first, these are the uncertain ones.

<img src="images/check.png" alt="The check: picture, result and list of objects with their confidence" width="900">

| You want to | Do this |
|---|---|
| Correct a label | Change the text in the list |
| Leave something out | Remove its check mark |
| Turn an arrow around | Click the two arrows next to the connection |
| Attach an arrow to another shape | Choose the source or target in the list |
| Add a missing connection | **Add connection**, then click the two shapes |
| Compare picture and result | **Overlay** or **Difference** |

Then click **Insert reviewed objects**.

## 5. Keep working

**You see** the diagram in the main view. From here you can

- click **Open in draw.io**: it opens in a new tab and receives the diagram once,
- **Save** it as a `.drawio` file, or
- **Export** it as PNG or SVG. Both contain the diagram, draw.io opens them again as shapes.

Undo takes back the last step. The next capture is added to the same diagram.

## Without a picture

Write the connections into the field **Text → diagram**, one per line, and click **Create diagram**:

```text
Browser -> API Gateway: HTTPS
API Gateway -> Order Service: REST
API Gateway -> Catalog
Order Service -> Order DB: writes
Order Service -> Payment: charge
```

<img src="images/guide-text.png" alt="The diagram made from the five lines" width="900">

Mermaid flowcharts, C4 models, tables and lists work too. **Notations** below the field shows examples.

## If something does not work

| Problem | Solution |
|---|---|
| Texts are wrong or missing | Zoom in on the original before you capture, and crop closer. Small and pale letters are the most common reason. |
| The capture is black or not allowed | On a Mac allow your browser under *System Settings > Privacy & Security > Screen & System Audio Recording* and restart it. On a managed computer a policy may block it, open a screenshot as a file instead. |
| A single tab is not offered | Firefox and Safari only share windows and screens. Capture the window and crop it. |
| Capture does nothing after a double click on `index.html` | That is the server version. Start it with `Start Dromedraft.command` or `Start Dromedraft.bat`, or use the single file. |
| draw.io does not open | Allow pop-ups for the page, or save the file and open it in draw.io. |
| The result is far off | Photos, sketches on paper and data charts are not the goal. **Insert as image** keeps them as a picture. |

More answers are in the [user guide](https://gemujekt.github.io/dromedraft/manual.html#fehler). A diagram still comes out wrong? [Report it](https://github.com/gemujekt/dromedraft/issues/new/choose) with a picture you are allowed to share.
