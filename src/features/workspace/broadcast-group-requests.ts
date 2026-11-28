import { createStore } from "zustand/vanilla";

/** The Terminal a New Broadcast group dialog is open for (`NewBroadcastGroupDialog`, rendered once per Window). */
export const newBroadcastGroupRequests = createStore<{ paneId: string | null }>(() => ({ paneId: null }));
export const requestNewBroadcastGroup = (paneId: string) => newBroadcastGroupRequests.setState({ paneId });
