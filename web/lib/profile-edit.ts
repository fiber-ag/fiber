/** Profiles can be pinned only in local development: the deployed site must not let anyone rewrite one. */
export const editable = () => process.env.NODE_ENV === "development";
