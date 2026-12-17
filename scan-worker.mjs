// Runs the free handwriting model (TrOCR, by Microsoft) away from the screen, so the app and camera stay smooth.
// It gets small pictures of single written lines and sends back the text it read.
const TF_URL = 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@4.3.2';
const MODEL = 'Xenova/trocr-small-handwritten';
let pipeP = null, tf = null;

function load() {
  if (!pipeP) pipeP = (async () => {
    tf = await import(TF_URL);
    tf.env.allowLocalModels = false;
    const files = {};
    return tf.pipeline('image-to-text', MODEL, {
      progress_callback: p => {
        if (!p || !p.file || p.status !== 'progress' || !p.total) return;
        files[p.file] = { l: p.loaded || 0, t: p.total };
        let l = 0, t = 0; Object.keys(files).forEach(k => { l += files[k].l; t += files[k].t; });
        if (t) self.postMessage({ type: 'progress', pct: Math.min(99, Math.round(l / t * 100)) });
      }
    });
  })().catch(e => { pipeP = null; throw e; });
  return pipeP;
}

self.onmessage = async ev => {
  const { id, crops } = ev.data || {};
  try {
    const pipe = await load();
    const texts = [];
    for (const c of crops || []) {
      const img = new tf.RawImage(new Uint8ClampedArray(c.data), c.width, c.height, 4);
      const r = await pipe(img, { max_new_tokens: 40 });
      texts.push(r && r[0] ? r[0].generated_text : '');
    }
    self.postMessage({ type: 'done', id, texts });
  } catch (e) {
    self.postMessage({ type: 'error', id, error: String((e && e.message) || e) });
  }
};
