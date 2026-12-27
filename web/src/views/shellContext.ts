import { createContext, useContext } from 'react';
import type { Id } from '../api/types.ts';

export interface ShellApi {
  openSidebar: () => void;
  newThread: (channelId?: Id) => void;
}

export const ShellContext = createContext<ShellApi>({ openSidebar: () => {}, newThread: () => {} });

export const useShell = () => useContext(ShellContext);
