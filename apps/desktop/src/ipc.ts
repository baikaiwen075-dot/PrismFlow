export const channel = (method: string) => `prism:${method}`;
export const batchChannel = (id: string) => channel(`progress:${id}`);
