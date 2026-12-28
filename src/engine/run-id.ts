/** Run ids used as a single Git ref component (pins and delivery branches). */
export const isRefRunId = (id: string): boolean =>
  /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,127}$/.test(id) &&
  !id.includes("..") &&
  !/(?:\.|\.lock)$/i.test(id);
