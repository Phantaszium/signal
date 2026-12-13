import { TopicEditor } from "@/components/topics/TopicEditor";

export const metadata = { title: "New topic" };
// Creating a topic starts its first 90-day look-back with after(), which
// runs within this page's server-action time limit.
export const maxDuration = 300;

export default function NewTopicPage() {
  return <TopicEditor id={null} />;
}
