// The address a server offers for help, from /setup-status. Unset on most self-hosted servers, so no link shows.
let supportEmail: string | null = null;

export const setSupportEmail = (email: string | null | undefined) => { supportEmail = email || null; };
export const getSupportEmail = () => supportEmail;
