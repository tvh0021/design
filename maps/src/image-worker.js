/**
 * Fetches and decodes one image away from the page. Safari decodes on the
 * thread that asks, so asking from here keeps the globe moving meanwhile.
 * In: the image's full URL. Out: { image } as an ImageBitmap, or { error }.
 */
self.onmessage = async (e) => {
  try {
    const r = await fetch(e.data);
    if (!r.ok) throw new Error(`HTTP error ${r.status}`);
    const image = await createImageBitmap(await r.blob());
    self.postMessage({ image }, [image]);
  } catch (err) {
    self.postMessage({ error: String(err) });
  }
};
