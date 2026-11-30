import { redirect } from "next/navigation";
import { Onboarding } from "@/components/onboarding/Onboarding";
import { currentTopics, requireAccount } from "@/lib/auth/session";

export const metadata = { title: "Set up your research profile" };
// Finishing onboarding starts the first 90-day look-back with after(), which
// runs within this page's server-action time limit.
export const maxDuration = 300;

export default async function OnboardingPage() {
  const account = await requireAccount();
  if ((await currentTopics(account.id)).length) redirect("/home");
  return <Onboarding email={account.email} />;
}
