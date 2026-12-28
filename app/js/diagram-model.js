// diagram-model.js: the diagram the app works on, held as mxfile XML.
//
// Everything runs locally: converters produce cells, app.js merges them into
// `currentXml`, diagram-view.js draws it. Handing it over to draw.io is a
// separate, explicit step (drawio.js).
//
// Events: 'ready'   first document available
//         'change'  the document changed (detail: { xml })
//         'loaded'  the whole document was replaced (open, new)

export class DiagramModel extends EventTarget {
  constructor() {
    super();
    this.currentXml = null;
    this.ready = false;
  }

  /** Show the first document. */
  start(xml) {
    this.currentXml = xml;
    this.ready = true;
    this.dispatchEvent(new CustomEvent('ready'));
  }

  /** Replace the whole document. */
  load(xml) {
    this.update(xml);
    this.dispatchEvent(new CustomEvent('loaded'));
  }

  /** Continue with a new state of the same document. */
  update(xml) {
    this.currentXml = xml;
    this.dispatchEvent(new CustomEvent('change', { detail: { xml } }));
  }
}
