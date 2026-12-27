/*
 * A window of one model's alone among those of its account (docs/design/m4-quota-switch.md §2):
 * it holds that model back and no other. The log tells it by the window's name.
 */

const MODEL = "model:";

export const modelWindow = (model: string): string => `${MODEL}${model}`;

export const isModelWindow = (window: string): boolean => window.startsWith(MODEL);

/** Whether `window` has a say on an AI of `model`: the account's all have. */
export const windowHolds = (window: string, model: string): boolean =>
  !isModelWindow(window) || window === modelWindow(model);
