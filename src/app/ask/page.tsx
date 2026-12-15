import type { Metadata, Viewport } from "next";
import { ChatPage } from "@/components/chat/chat-page";

/** "Ask the pool" as a full page: /ask. Behind the app's sign-in like every page. */
export const metadata: Metadata = { title: "Ask the pool" };
export const viewport: Viewport = { width: "device-width", initialScale: 1, themeColor: "#212121", colorScheme: "dark" };

export default function AskPage() {
  return <ChatPage />;
}
