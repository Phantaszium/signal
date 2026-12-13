import Link from "next/link";

export default function TopicNotFound() {
  return (
    <div className="px-6 py-16 text-center lg:px-10">
      <p className="text-[15px] font-medium text-ink">Topic not found</p>
      <Link href="/research" className="mt-3 inline-block text-[13px] font-medium text-accent hover:underline">
        ← My Research
      </Link>
    </div>
  );
}
