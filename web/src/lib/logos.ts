// What the workspace logo and channel logos accept. The server checks the same. No GIF: animated
// logos don't belong in the side menu and the tab bar.
export const LOGO_TYPES = /^image\/(png|jpe?g|webp)$/;
export const LOGO_ACCEPT = 'image/png,image/jpeg,image/webp';
export const LOGO_MAX = 4 * 1024 * 1024;
