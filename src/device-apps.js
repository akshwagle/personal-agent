// The app lists the router chooses from: this Mac's installed apps and the apps each active phone chose to share.
export function deviceApps({ macNames, devices = [], phoneApps = {}, attached = [] } = {}) {
  const phone = devices.filter(device => !device.revoked).flatMap(device => {
    const names = phoneApps[device.id]?.names;
    return Array.isArray(names) ? names.filter(name => typeof name === "string") : [];
  });
  const lists = {
    mac: { apps: Array.isArray(macNames) ? macNames : [] },
    phone: { apps: [...new Set(phone)] },
  };
  // Once the owner attaches apps on a device, only those apps are used there. Attached apps that are no longer installed drop out.
  for (const device of ["mac", "phone"]) {
    const chosen = attached.filter(item => item.device === device && lists[device].apps.includes(item.name)).map(item => item.name);
    if (chosen.length) lists[device].attached = chosen;
  }
  return lists;
}
