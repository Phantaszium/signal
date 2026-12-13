import { notFound } from "next/navigation";
import { TopicEditor } from "@/components/topics/TopicEditor";
import { currentTopics, requireAccount } from "@/lib/auth/session";

export const metadata = { title: "Topic" };

export default async function TopicPage({ params }: PageProps<"/topics/[id]">) {
  const { id } = await params;
  // Another user's topic, or a deleted one, is a 404 rather than a page that
  // says "not found" with a 200.
  const account = await requireAccount();
  const topics = await currentTopics(account.id);
  if (!topics.some((t) => t.id === id)) notFound();
  return <TopicEditor id={id} />;
}
