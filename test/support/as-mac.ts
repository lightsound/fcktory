import { afterAll, beforeAll } from "vitest";

/**
 * Has this file's tests take the state directories a Mac makes: Linux's belong to a user that
 * scripts/lima/provision.sh adds, and a machine without a box to run has none.
 */
export const asMac = () => {
  const own = process.platform;
  const set = (value: string) => Object.defineProperty(process, "platform", { value });
  beforeAll(() => void set("darwin"));
  afterAll(() => void set(own));
};
