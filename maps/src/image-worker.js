/**
 * Fetches and decodes terrain tiles away from the page. Safari decodes on the
 * thread that asks, so asking from here keeps the globe moving meanwhile.
 * In: { key, url, crop: [x, y, w, h] }. Out: { key, image } with an ImageBitmap, or null on failure.
 */
self.onmessage = async ({ data: { key, url, crop } }) => {
  try {
    const r = await fetch(url);
    if (!r.ok) throw new Error(`HTTP error ${r.status}`);
    const image = await createImageBitmap(await r.blob(), ...crop);
    self.postMessage({ key, image }, [image]);
  } catch (err) {
    self.postMessage({ key, image: null });
  }
};
