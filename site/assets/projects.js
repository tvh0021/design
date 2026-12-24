// Each project preview plays once when it comes on screen, then holds its finished picture. Pointing at the
// card, or reaching it with the keyboard, plays it again. Without this script, or with reduced motion, each
// one holds its finished picture.
const reduced = matchMedia('(prefers-reduced-motion: reduce)');
const views = [...document.querySelectorAll('.view')];
const play = v => { if (!reduced.matches) v.classList.add('run'); };
const watch = new IntersectionObserver(entries => {
  for (const e of entries) { if (e.intersectionRatio >= 0.35) play(e.target); else e.target.classList.remove('run'); }
}, { threshold: 0.35 });
for (const v of views) {
  watch.observe(v);
  v.addEventListener('animationend', () => v.classList.remove('run'));
  const card = v.closest('a');
  card.addEventListener('pointerenter', () => play(v));
  card.addEventListener('focus', () => play(v));
}
reduced.addEventListener('change', () => views.forEach(v => v.classList.remove('run')));
