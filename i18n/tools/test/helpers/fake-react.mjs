// Test helper: just enough of React's hooks to drive a component by hand, with no DOM and no renderer.
//
// renderToStaticMarkup runs neither effects nor event handlers, so a component whose behaviour is "after mount, read
// X; on change, do Y" cannot be tested with it. This runtime supports useState and useEffect (and nothing else: the
// rest of React comes from the real module), and the test decides when each step happens:
//
//   const rt = fakeReact(realReact);
//   const element = rt.render(Component);   // a render: hooks read their slots; an effect is only queued
//   rt.runEffects();                        // "after mount": run what the last renders queued
//   rt.render(Component);                   // the render that follows a state change
//
// A state setter updates its slot at once and does not re-render; the test calls render again. An effect is queued
// on the render where its deps first appear or change, like React's.

/** @param {object} realReact the real react module; its other exports are passed through */
export function fakeReact(realReact) {
  const slots = [];
  let cursor = 0;
  let queue = [];

  const sameDeps = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((x, i) => Object.is(x, b[i]));

  const react = {
    ...realReact,
    useState(initial) {
      const slot = (slots[cursor] ??= { value: typeof initial === "function" ? initial() : initial });
      cursor++;
      return [slot.value, (next) => { slot.value = typeof next === "function" ? next(slot.value) : next; }];
    },
    useEffect(fn, deps) {
      const previous = slots[cursor];
      if (!previous || !sameDeps(previous.deps, deps)) {
        slots[cursor] = { deps, fn };
        queue.push(slots[cursor]);
      }
      cursor++;
    },
  };

  return {
    react,
    /** Call the component once, as a render. @returns {any} what it returned (a React element) */
    render(Component, props = {}) {
      cursor = 0;
      return Component(props);
    },
    /** Run, in order, the effects queued since the last call. */
    runEffects() {
      const due = queue;
      queue = [];
      for (const effect of due) effect.fn();
    },
  };
}
