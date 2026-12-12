import { Button } from "@base-ui/react/button";
import { Dialog } from "@base-ui/react/dialog";
import { Input } from "@base-ui/react/input";
import { useMutation } from "@tanstack/react-query";
import { Users } from "lucide-react";

export function OrganizationSetup() {
  const setup = useMutation({
    mutationFn: async (name: string) => {
      const response = await fetch("/api/organizations", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name }),
      });
      if (!response.ok) throw new Error("Could not set up the organization.");
      const { id } = await response.json() as { id: string };
      const switched = await fetch("/auth/switch-org", {
        method: "POST", body: new URLSearchParams({ organization_id: id }),
      });
      if (!switched.ok) throw new Error("Sign in again to select your organization.");
      location.reload();
    },
  });
  return <Dialog.Root>
    <Dialog.Trigger className="row"><Users />Set up organization</Dialog.Trigger>
    <Dialog.Portal>
      <Dialog.Backdrop className="fixed inset-0 z-40 bg-black/60" />
      <Dialog.Popup className="fixed top-1/2 left-1/2 z-50 w-[min(92vw,25rem)] -translate-1/2 rounded-2xl border border-white/10 bg-[#242526] p-6">
        <Dialog.Title className="text-lg font-medium">Set up organization</Dialog.Title>
        <Dialog.Description className="mt-2 text-sm text-neutral-400">
          Create or open your organization to share app conversations. Existing chats stay private until you share them.
        </Dialog.Description>
        <form onSubmit={(event) => {
          event.preventDefault();
          setup.mutate(String(new FormData(event.currentTarget).get("name")).trim());
        }}>
          <Input autoFocus name="name" aria-label="Organization name" placeholder="Organization name" required maxLength={80}
            className="my-5 w-full rounded-lg border border-white/15 bg-black/20 px-3 py-2" />
          {setup.error && <p role="alert" className="mb-3 text-sm text-orange-200">{setup.error.message}</p>}
          <div className="flex justify-end gap-2">
            <Dialog.Close className="row">Cancel</Dialog.Close>
            <Button type="submit" disabled={setup.isPending} className="row bg-orange-300 text-neutral-950 hover:bg-orange-200">Continue</Button>
          </div>
        </form>
      </Dialog.Popup>
    </Dialog.Portal>
  </Dialog.Root>;
}
