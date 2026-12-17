// A working route per app and task, kept so the next command can start from it. A route is tool names and the names of the
// slots they fill ("destination", "item"); what was typed or answered is never part of it. A shortcut is offered at the third use.
const NAME = /^[a-z][a-z0-9_]{0,39}$/;
const SAFE_KEY = /^[a-z0-9-]{1,60}$/;

export function createRecipes(store) {
  const read = () => store.setting("recipes", {});
  const idOf = (app, task) => `${app}:${task}`;
  const entry = (app, task) => read()[idOf(app, task)] ?? { route: null, uses: 0, accepted: false };
  const write = (app, task, next) => store.saveSetting("recipes", { ...read(), [idOf(app, task)]: next });
  return {
    save(app, task, route) {
      const valid = SAFE_KEY.test(app) && SAFE_KEY.test(task) && Array.isArray(route) && route.length > 0 && route.length <= 20
        && route.every(step => step && typeof step.tool === "string" && NAME.test(step.tool) && Array.isArray(step.slots) && step.slots.every(slot => NAME.test(slot))
          && Object.keys(step).every(key => key === "tool" || key === "slots"));
      if (!valid) return { ok: false, error: "A route is tool names and slot names only." };
      write(app, task, { ...entry(app, task), route });
      return { ok: true };
    },
    find: (app, task) => entry(app, task).route,
    use(app, task) { const now = entry(app, task); write(app, task, { ...now, uses: now.uses + 1 }); return now.uses + 1; },
    offerShortcut(app, task) { const now = entry(app, task); return now.uses >= 3 && !now.accepted; },
    acceptShortcut(app, task) { write(app, task, { ...entry(app, task), accepted: true }); },
  };
}
