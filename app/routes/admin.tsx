import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
	Activity,
	ArrowLeft,
	AtSign,
	CheckCircle2,
	ChevronDown,
	ChevronRight,
	CircleDashed,
	Download,
	Globe,
	History,
	Inbox,
	Info,
	ListChecks,
	Pencil,
	Plus,
	RefreshCw,
	Trash2,
	Upload,
	UserPlus,
	Users,
	Webhook,
	TriangleAlert,
} from "lucide-react";
import { useState } from "react";
import { Link } from "react-router";
import { toast } from "sonner";
import type {
	AdminHealth,
	AdminJobs,
	InboundReplayResult,
	Alias,
	AuditEntry,
	BackupData,
	DirectoryUser,
	DirectoryUsers,
	Domain,
	DomainHealth,
	EmailEventSetupStatus,
	EmailEventSubscriptionResult,
	ImportJob,
	Mailbox,
	MailboxBackup,
	MailboxRole,
	Member,
	RestoreResult,
	SetupStatus,
} from "../../shared/api";
import { AUDIT_ACTIONS } from "../../shared/api";
import { ConfirmDialog } from "~/components/mail/LabelDialog";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { Label } from "~/components/ui/label";
import { TooltipProvider } from "~/components/ui/tooltip";
import { apiFetch, apiFileUrl, queryKeys, useMe } from "~/lib/api";
import { formatFullDate, formatRelativeShort, formatSize } from "~/lib/format";
import { cn } from "~/lib/utils";
import type { Route } from "./+types/admin";

export function meta(_: Route.MetaArgs) {
	return [{ title: "Manage mailboxes - Mail" }];
}

const adminKeys = {
	domains: ["admin", "domains"] as const,
	mailboxes: ["admin", "mailboxes"] as const,
	members: (id: string) => ["admin", "members", id] as const,
	aliases: (id: string) => ["admin", "aliases", id] as const,
	backups: (id: string) => ["admin", "backups", id] as const,
	audit: (query: string) => ["admin", "audit", query] as const,
	users: ["admin", "users"] as const,
	health: ["admin", "health"] as const,
	systemHealth: ["admin", "system-health"] as const,
	jobs: ["admin", "jobs"] as const,
	events: ["admin", "events"] as const,
	setup: ["admin", "setup"] as const,
};

/** Admin screen: domains this install serves, mailboxes on them, and who can open each. */
export default function AdminPage() {
	const { data: me, isPending } = useMe();

	if (isPending) return <div className="min-h-svh bg-mail-canvas" aria-busy />;
	if (!me?.isAdmin) {
		return (
			<main className="flex min-h-svh items-center justify-center bg-mail-canvas p-6 text-center text-sm">
				<p>
					Only administrators can manage mailboxes.{" "}
					<Link to="/" className="text-primary underline">
						Back to mail
					</Link>
				</p>
			</main>
		);
	}

	return (
		<TooltipProvider>
			<div className="min-h-svh bg-mail-canvas">
				<header className="flex h-16 items-center gap-3 px-4">
					<Button variant="ghost" size="icon-lg" className="rounded-full" asChild>
						<Link to="/" aria-label="Back to mail">
							<ArrowLeft className="size-5" />
						</Link>
					</Button>
					<h1 className="text-xl">Manage mailboxes</h1>
					<span className="text-muted-foreground ml-auto text-sm">{me.email}</span>
				</header>
				<main className="mx-auto flex max-w-4xl flex-col gap-6 px-4 pb-16">
					<SetupSection />
					<DomainsSection />
					<MailboxesSection />
					<UsersSection />
					<OperationsSection />
					<DeliveryEventsSection />
					<BackupSection />
					<AuditSection />
				</main>
			</div>
		</TooltipProvider>
	);
}

function Section({ title, icon: Icon, children }: { title: string; icon: typeof Globe; children: React.ReactNode }) {
	return (
		<section className="rounded-2xl bg-mail-surface p-5 shadow-xs">
			<h2 className="mb-4 flex items-center gap-2 text-base font-medium">
				<Icon className="size-5 text-muted-foreground" aria-hidden /> {title}
			</h2>
			{children}
		</section>
	);
}

function useInvalidateAll() {
	const queryClient = useQueryClient();
	return () => {
		queryClient.invalidateQueries({ queryKey: ["admin"] });
		queryClient.invalidateQueries({ queryKey: queryKeys.me });
	};
}

// ---- Domains -----------------------------------------------------------------

const SETUP_STATE = {
	done: { icon: CheckCircle2, className: "text-emerald-600 dark:text-emerald-400", label: "Done" },
	todo: { icon: CircleDashed, className: "text-muted-foreground", label: "To do" },
	warn: { icon: TriangleAlert, className: "text-amber-600 dark:text-amber-400", label: "Needs attention" },
	info: { icon: Info, className: "text-muted-foreground", label: "Optional" },
} as const;

/** First-run checklist. It reports what is configured and what has actually worked. */
function SetupSection() {
	const { data, isPending, isError, error, refetch, isFetching } = useQuery({
		queryKey: adminKeys.setup,
		queryFn: () => apiFetch<SetupStatus>("/admin/setup"),
	});
	const percent = data && data.total > 0 ? Math.round((data.done / data.total) * 100) : 0;
	return (
		<Section title="Setup" icon={ListChecks}>
			<p className="text-muted-foreground mb-4 text-sm">
				The Deploy button creates the Worker, R2, Durable Objects and queues. These checks show what still needs your
				domain, Access policy or first message.
			</p>
			{isPending ? (
				<p className="text-sm text-muted-foreground">Checking…</p>
			) : isError ? (
				<div className="flex flex-wrap items-center gap-3 text-sm">
					<span className="text-destructive">Couldn't load the checklist: {error.message}</span>
					<Button variant="outline" size="sm" onClick={() => void refetch()}>
						Try again
					</Button>
				</div>
			) : data ? (
				<div className="grid gap-3">
					<div className="flex flex-wrap items-center gap-3">
						<p className="text-sm font-medium">
							{data.done} of {data.total} required checks done
						</p>
						<Button variant="outline" size="sm" onClick={() => void refetch()} disabled={isFetching}>
							<RefreshCw className={cn("size-4", isFetching && "animate-spin")} aria-hidden /> Refresh
						</Button>
					</div>
					<div
						className="h-1.5 overflow-hidden rounded-full bg-muted"
						role="progressbar"
						aria-label="Setup progress"
						aria-valuenow={percent}
						aria-valuemin={0}
						aria-valuemax={100}
					>
						<div className={percent === 100 ? "h-full bg-emerald-600" : "h-full bg-primary"} style={{ width: `${Math.max(percent, 2)}%` }} />
					</div>
					<ul className="divide-y rounded-lg border">
						{data.checks.map((check) => {
							const mark = SETUP_STATE[check.state];
							const Icon = mark.icon;
							return (
								<li key={check.id} className="flex flex-wrap items-start gap-3 p-3 text-sm">
									<Icon className={cn("mt-0.5 size-4 shrink-0", mark.className)} aria-label={mark.label} />
									<div className="min-w-0 flex-1">
										<p className="font-medium">{check.title}</p>
										<p className="text-muted-foreground">{check.detail}</p>
									</div>
									{check.href && (
										<Link to={check.href} className="text-primary text-sm underline">
											Open
										</Link>
									)}
								</li>
							);
						})}
					</ul>
					{percent === 100 && (
						<p className="text-sm text-emerald-700 dark:text-emerald-400">
							Every required check is done. Optional delivery events and tracking are listed above.
						</p>
					)}
				</div>
			) : null}
		</Section>
	);
}

function DomainsSection() {
	const { data: domains } = useQuery({ queryKey: adminKeys.domains, queryFn: () => apiFetch<Domain[]>("/admin/domains") });
	const { data: mailboxes } = useQuery({ queryKey: adminKeys.mailboxes, queryFn: () => apiFetch<Mailbox[]>("/admin/mailboxes") });
	const { data: health } = useQuery({ queryKey: adminKeys.health, queryFn: () => apiFetch<DomainHealth[]>("/admin/domains/health") });
	const invalidate = useInvalidateAll();
	const [domain, setDomain] = useState("");
	const [removing, setRemoving] = useState<string | null>(null);

	const add = useMutation({
		mutationFn: (d: string) => apiFetch<Domain>("/admin/domains", { method: "POST", body: JSON.stringify({ domain: d }) }),
		onSuccess: (d) => {
			toast(`Added ${d.domain}.`);
			setDomain("");
			invalidate();
		},
		onError: (err) => toast.error(err.message),
	});
	const remove = useMutation({
		mutationFn: (d: string) => apiFetch(`/admin/domains/${encodeURIComponent(d)}`, { method: "DELETE" }),
		onSuccess: (_, d) => {
			toast(`Removed ${d}.`);
			invalidate();
		},
		onError: (err) => toast.error(err.message),
	});
	const setCatchAll = useMutation({
		mutationFn: ({ domain, mailboxId }: { domain: string; mailboxId: string | null }) =>
			apiFetch<Domain>(`/admin/domains/${encodeURIComponent(domain)}/catch-all`, {
				method: "PUT",
				body: JSON.stringify({ mailboxId }),
			}),
		onSuccess: (d) => {
			toast(d.catchAllMailboxId ? `Catch-all for ${d.domain} updated.` : `Catch-all for ${d.domain} cleared.`);
			invalidate();
		},
		onError: (err) => toast.error(err.message),
	});

	return (
		<Section title="Domains" icon={Globe}>
			<p className="text-muted-foreground mb-4 text-sm">
				For each domain, turn on Cloudflare Email Routing and add a catch-all rule that sends to this Worker. Mail to addresses
				without a mailbox or alias is rejected, unless the domain has a catch-all mailbox.
			</p>
			<ul className="mb-4 divide-y rounded-lg border">
				{domains?.length === 0 && <li className="text-muted-foreground p-3 text-sm">No domains yet.</li>}
				{domains?.map((d) => {
					const info = health?.find((h) => h.domain === d.domain);
					return (
						<li key={d.domain} className="p-3 text-sm">
							<div className="flex flex-wrap items-center gap-x-3 gap-y-2">
								<span className="font-medium">{d.domain}</span>
								<label className="ml-auto flex min-w-0 items-center gap-2 text-xs text-muted-foreground">
									Catch-all
									<select
										aria-label={`Catch-all for ${d.domain}`}
										value={d.catchAllMailboxId ?? ""}
										onChange={(e) => setCatchAll.mutate({ domain: d.domain, mailboxId: e.target.value || null })}
										className="h-7 min-w-0 max-w-[14rem] rounded-md border bg-transparent px-1 text-xs"
									>
										<option value="">None (reject)</option>
										{mailboxes
											?.filter((m) => m.domain === d.domain)
											.map((m) => (
												<option key={m.id} value={m.id}>
													{m.address}
												</option>
											))}
									</select>
								</label>
								<Button variant="ghost" size="icon-sm" onClick={() => setRemoving(d.domain)} aria-label={`Remove ${d.domain}`}>
									<Trash2 className="size-4" />
								</Button>
							</div>
							{info && (
								<div className="mt-2 flex flex-wrap gap-1.5 text-xs">
									{info.checks.map((check) => (
										<span
											key={check.id}
											className={cn(
												"rounded-full border px-2 py-0.5",
												check.state === "ok" && "border-green-600/30 bg-green-600/10 text-green-800 dark:text-green-300",
												check.state === "warn" && "border-amber-600/30 bg-amber-600/10 text-amber-800 dark:text-amber-300",
												check.state === "info" && "border-border bg-muted/50 text-muted-foreground",
											)}
											title={check.detail}
										>
											{check.label}:{" "}
											{check.id === "receiving" || check.id === "sending"
												? check.state === "ok"
													? `seen ${formatRelativeShort(check.id === "receiving" ? info.lastReceivedAt! : info.lastSentAt!)}`
													: "not yet"
												: check.detail}
										</span>
									))}
								</div>
							)}
						</li>
					);
				})}
			</ul>
			<form
				className="flex items-end gap-2"
				onSubmit={(e) => {
					e.preventDefault();
					add.mutate(domain.trim());
				}}
			>
				<div className="flex flex-1 flex-col gap-1.5">
					<Label htmlFor="new-domain">Add domain</Label>
					<Input id="new-domain" placeholder="example.com" value={domain} onChange={(e) => setDomain(e.target.value)} />
				</div>
				<Button type="submit" disabled={!domain.trim() || add.isPending}>
					<Plus className="size-4" /> Add
				</Button>
			</form>
			<ConfirmDialog
				open={removing !== null}
				onOpenChange={(o) => !o && setRemoving(null)}
				title={`Remove ${removing}?`}
				description="Only domains without mailboxes can be removed."
				confirmLabel="Remove"
				onConfirm={() => remove.mutate(removing!)}
			/>
		</Section>
	);
}

// ---- Mailboxes ---------------------------------------------------------------

function MailboxesSection() {
	const { data: domains } = useQuery({ queryKey: adminKeys.domains, queryFn: () => apiFetch<Domain[]>("/admin/domains") });
	const { data: mailboxes } = useQuery({ queryKey: adminKeys.mailboxes, queryFn: () => apiFetch<Mailbox[]>("/admin/mailboxes") });
	const invalidate = useInvalidateAll();
	const [local, setLocal] = useState("");
	const [domain, setDomain] = useState("");
	const [displayName, setDisplayName] = useState("");
	const [owner, setOwner] = useState("");
	const [open, setOpen] = useState<string | null>(null);
	const [deleting, setDeleting] = useState<Mailbox | null>(null);
	const [renaming, setRenaming] = useState<string | null>(null);
	const [newName, setNewName] = useState("");
	const chosenDomain = domain || domains?.[0]?.domain || "";

	const create = useMutation({
		mutationFn: () =>
			apiFetch<Mailbox>("/admin/mailboxes", {
				method: "POST",
				body: JSON.stringify({
					address: `${local.trim()}@${chosenDomain}`,
					displayName: displayName.trim(),
					...(owner.trim() ? { ownerEmail: owner.trim() } : {}),
				}),
			}),
		onSuccess: (m) => {
			toast(`Created ${m.address}.`);
			setLocal("");
			setDisplayName("");
			setOwner("");
			invalidate();
		},
		onError: (err) => toast.error(err.message),
	});
	const remove = useMutation({
		mutationFn: (id: string) => apiFetch(`/admin/mailboxes/${id}`, { method: "DELETE" }),
		onSuccess: () => {
			toast("Mailbox removed.");
			invalidate();
		},
		onError: (err) => toast.error(err.message),
	});
	const rename = useMutation({
		mutationFn: ({ id, displayName }: { id: string; displayName: string }) =>
			apiFetch<Mailbox>(`/admin/mailboxes/${id}`, { method: "PATCH", body: JSON.stringify({ displayName }) }),
		onSuccess: () => {
			toast("Mailbox renamed.");
			setRenaming(null);
			invalidate();
		},
		onError: (err) => toast.error(err.message),
	});

	return (
		<Section title="Mailboxes" icon={Inbox}>
			<p className="text-muted-foreground mb-4 text-sm">
				A mailbox's Advanced page holds its API tokens, webhooks, imports, backup schedule and update status.
			</p>
			<ul className="mb-6 divide-y rounded-lg border">
				{mailboxes?.length === 0 && <li className="text-muted-foreground p-3 text-sm">No mailboxes yet.</li>}
				{mailboxes?.map((m) => (
					<li key={m.id} className="text-sm">
						<div className="flex items-center gap-2 p-3">
							<button
								type="button"
								onClick={() => setOpen(open === m.id ? null : m.id)}
								className="flex flex-1 items-center gap-2 text-left"
								aria-expanded={open === m.id}
							>
								{open === m.id ? <ChevronDown className="size-4" /> : <ChevronRight className="size-4" />}
								<span className="font-medium">{m.displayName}</span>
								<span className="text-muted-foreground">&lt;{m.address}&gt;</span>
							</button>
							<Button variant="ghost" size="sm" asChild>
								<Link to={`/mail/${m.id}/advanced`}>Advanced</Link>
							</Button>
							<Button variant="ghost" size="sm" asChild>
								<Link to={`/mail/${m.id}/inbox`}>Open</Link>
							</Button>
							<Button
								variant="ghost"
								size="icon-sm"
								onClick={() => {
									setRenaming(m.id);
									setNewName(m.displayName);
								}}
								aria-label={`Rename ${m.address}`}
							>
								<Pencil className="size-4" />
							</Button>
							<Button variant="ghost" size="icon-sm" onClick={() => setDeleting(m)} aria-label={`Delete ${m.address}`}>
								<Trash2 className="size-4" />
							</Button>
						</div>
						{renaming === m.id && (
							<form
								className="flex items-center gap-2 border-t px-3 py-2"
								onSubmit={(e) => {
									e.preventDefault();
									if (newName.trim()) rename.mutate({ id: m.id, displayName: newName.trim() });
								}}
							>
								<label htmlFor={`rename-${m.id}`} className="text-muted-foreground text-xs">
									Display name
								</label>
								<Input id={`rename-${m.id}`} value={newName} onChange={(e) => setNewName(e.target.value)} className="h-8 max-w-xs" />
								<Button type="submit" size="sm" disabled={!newName.trim() || rename.isPending}>
									Save
								</Button>
								<Button type="button" variant="ghost" size="sm" onClick={() => setRenaming(null)}>
									Cancel
								</Button>
							</form>
						)}
						{open === m.id && (
							<>
								<Aliases mailbox={m} />
								<Members mailbox={m} />
								<MailboxBackups mailbox={m} />
							</>
						)}
					</li>
				))}
			</ul>

			<h3 className="mb-3 text-sm font-medium">New mailbox</h3>
			{domains?.length === 0 ? (
				<p className="text-muted-foreground text-sm">Add a domain first.</p>
			) : (
				<form
					className="grid gap-3 sm:grid-cols-2"
					onSubmit={(e) => {
						e.preventDefault();
						create.mutate();
					}}
				>
					<div className="flex flex-col gap-1.5">
						<Label htmlFor="mb-local">Address</Label>
						<div className="flex items-center gap-1">
							<Input id="mb-local" placeholder="hello" value={local} onChange={(e) => setLocal(e.target.value)} />
							<span className="text-muted-foreground">@</span>
							<select
								aria-label="Domain"
								value={chosenDomain}
								onChange={(e) => setDomain(e.target.value)}
								className="h-8 rounded-lg border bg-transparent px-2 text-sm"
							>
								{domains?.map((d) => (
									<option key={d.domain} value={d.domain}>
										{d.domain}
									</option>
								))}
							</select>
						</div>
					</div>
					<div className="flex flex-col gap-1.5">
						<Label htmlFor="mb-name">Display name</Label>
						<Input id="mb-name" placeholder="Hello" value={displayName} onChange={(e) => setDisplayName(e.target.value)} />
					</div>
					<div className="flex flex-col gap-1.5 sm:col-span-2">
						<Label htmlFor="mb-owner">Owner (optional)</Label>
						<Input
							id="mb-owner"
							type="email"
							placeholder="person@company.com — the email they sign in with"
							value={owner}
							onChange={(e) => setOwner(e.target.value)}
						/>
					</div>
					<div className="sm:col-span-2">
						<Button type="submit" disabled={!local.trim() || !displayName.trim() || create.isPending}>
							<Plus className="size-4" /> Create mailbox
						</Button>
					</div>
				</form>
			)}

			<ConfirmDialog
				open={deleting !== null}
				onOpenChange={(o) => !o && setDeleting(null)}
				title={`Delete ${deleting?.address}?`}
				description="The address stops receiving mail and nobody can open it any more. Stored messages are not purged yet."
				confirmLabel="Delete mailbox"
				onConfirm={() => remove.mutate(deleting!.id)}
			/>
		</Section>
	);
}

function Aliases({ mailbox }: { mailbox: Mailbox }) {
	const queryClient = useQueryClient();
	const key = adminKeys.aliases(mailbox.id);
	const { data: aliases } = useQuery({ queryKey: key, queryFn: () => apiFetch<Alias[]>(`/admin/aliases?mailboxId=${mailbox.id}`) });
	const { data: domains } = useQuery({ queryKey: adminKeys.domains, queryFn: () => apiFetch<Domain[]>("/admin/domains") });
	const [local, setLocal] = useState("");
	const [displayName, setDisplayName] = useState("");
	const [domain, setDomain] = useState(mailbox.domain);
	const chosenDomain = domain || mailbox.domain;
	const refresh = () => {
		queryClient.invalidateQueries({ queryKey: key });
		queryClient.invalidateQueries({ queryKey: adminKeys.mailboxes });
		queryClient.invalidateQueries({ queryKey: queryKeys.me });
	};

	const save = useMutation({
		mutationFn: () =>
			apiFetch<Alias>("/admin/aliases", {
				method: "POST",
				body: JSON.stringify({ address: `${local.trim()}@${chosenDomain}`, mailboxId: mailbox.id, displayName: displayName.trim() }),
			}),
		onSuccess: (a) => {
			toast(`Added alias ${a.address}.`);
			setLocal("");
			setDisplayName("");
			refresh();
		},
		onError: (err) => toast.error(err.message),
	});
	const rename = useMutation({
		mutationFn: ({ address, name }: { address: string; name: string }) =>
			apiFetch<Alias>(`/admin/aliases/${encodeURIComponent(address)}`, {
				method: "PATCH",
				body: JSON.stringify({ displayName: name }),
			}),
		onSuccess: (a) => {
			toast(`Updated the name for ${a.address}.`);
			refresh();
		},
		onError: (err) => toast.error(err.message),
	});
	const remove = useMutation({
		mutationFn: (address: string) => apiFetch(`/admin/aliases/${encodeURIComponent(address)}`, { method: "DELETE" }),
		onSuccess: (_, address) => {
			toast(`Removed ${address}.`);
			refresh();
		},
		onError: (err) => toast.error(err.message),
	});

	return (
		<div className="border-t bg-mail-canvas/50 px-9 py-3">
			<p className="text-muted-foreground mb-2 flex items-center gap-1.5 text-xs">
				<AtSign className="size-3.5" aria-hidden /> Aliases: other addresses on a served domain that deliver here.
			</p>
			<ul className="mb-3 flex flex-col gap-1">
				{aliases?.length === 0 && <li className="text-muted-foreground text-sm">No aliases yet.</li>}
				{aliases?.map((a) => (
					<li key={a.address} className="flex flex-wrap items-center gap-2">
						<span className="min-w-0 flex-1 truncate">
							{a.displayName && <span className="font-medium">{a.displayName} </span>}
							<span>{a.address}</span>
						</span>
						<Input
							defaultValue={a.displayName}
							key={`${a.address}:${a.displayName}`}
							placeholder="Name (optional)"
							aria-label={`Display name for ${a.address}`}
							className="h-7 max-w-[10rem]"
							onBlur={(e) => {
								if (e.target.value.trim() !== a.displayName) rename.mutate({ address: a.address, name: e.target.value.trim() });
							}}
							onKeyDown={(e) => {
								if (e.key === "Enter") e.currentTarget.blur();
							}}
						/>
						<Button
							variant="ghost"
							size="icon-xs"
							onClick={() => remove.mutate(a.address)}
							aria-label={`Remove alias ${a.address}`}
						>
							<Trash2 className="size-3.5" />
						</Button>
					</li>
				))}
			</ul>
			<form
				className="flex flex-wrap items-center gap-2"
				onSubmit={(e) => {
					e.preventDefault();
					save.mutate();
				}}
			>
				<Input
					placeholder="alias"
					value={local}
					onChange={(e) => setLocal(e.target.value)}
					aria-label="Alias local part"
					className="h-7 min-w-0 max-w-[10rem] flex-1"
				/>
				<span className="text-muted-foreground text-xs">@</span>
				<select
					aria-label="Alias domain"
					value={chosenDomain}
					onChange={(e) => setDomain(e.target.value)}
					className="h-7 min-w-0 max-w-[10rem] rounded-md border bg-transparent px-1 text-xs"
				>
					{domains?.map((d) => (
						<option key={d.domain} value={d.domain}>
							{d.domain}
						</option>
					))}
				</select>
				<Input
					placeholder="Name (optional)"
					value={displayName}
					onChange={(e) => setDisplayName(e.target.value)}
					aria-label="Alias display name"
					className="h-7 max-w-[10rem]"
				/>
				<Button type="submit" size="sm" disabled={!local.trim() || save.isPending}>
					<Plus className="size-3.5" /> Add alias
				</Button>
			</form>
		</div>
	);
}

function Members({ mailbox }: { mailbox: Mailbox }) {
	const queryClient = useQueryClient();
	const key = adminKeys.members(mailbox.id);
	const { data: members } = useQuery({ queryKey: key, queryFn: () => apiFetch<Member[]>(`/admin/mailboxes/${mailbox.id}/members`) });
	const [email, setEmail] = useState("");
	const [role, setRole] = useState<MailboxRole>("member");
	const refresh = () => {
		queryClient.invalidateQueries({ queryKey: key });
		queryClient.invalidateQueries({ queryKey: adminKeys.users });
		queryClient.invalidateQueries({ queryKey: queryKeys.me });
	};

	const save = useMutation({
		mutationFn: (m: { email: string; role: MailboxRole }) =>
			apiFetch(`/admin/mailboxes/${mailbox.id}/members`, { method: "PUT", body: JSON.stringify(m) }),
		onSuccess: () => {
			setEmail("");
			refresh();
		},
		onError: (err) => toast.error(err.message),
	});
	const remove = useMutation({
		mutationFn: (e: string) => apiFetch(`/admin/mailboxes/${mailbox.id}/members/${encodeURIComponent(e)}`, { method: "DELETE" }),
		onSuccess: refresh,
		onError: (err) => toast.error(err.message),
	});

	return (
		<div className="border-t bg-mail-canvas/50 px-9 py-3">
			<p className="text-muted-foreground mb-2 text-xs">People who can open this mailbox (admins always can).</p>
			<ul className="mb-3 flex flex-col gap-1">
				{members?.length === 0 && <li className="text-muted-foreground text-sm">Nobody yet.</li>}
				{members?.map((m) => (
					<li key={m.userEmail} className="flex items-center gap-2">
						<span className="flex-1 truncate">{m.userEmail}</span>
						<select
							aria-label={`Role for ${m.userEmail}`}
							value={m.role}
							onChange={(e) => save.mutate({ email: m.userEmail, role: e.target.value as MailboxRole })}
							className="h-7 rounded-md border bg-transparent px-1 text-xs"
						>
							<option value="member">Member</option>
							<option value="owner">Owner</option>
							<option value="viewer">Viewer (read-only)</option>
						</select>
						<Button variant="ghost" size="icon-xs" onClick={() => remove.mutate(m.userEmail)} aria-label={`Remove ${m.userEmail}`}>
							<Trash2 className="size-3.5" />
						</Button>
					</li>
				))}
			</ul>
			<form
				className="flex items-center gap-2"
				onSubmit={(e) => {
					e.preventDefault();
					save.mutate({ email: email.trim(), role });
				}}
			>
				<Input
					type="email"
					placeholder="person@company.com"
					value={email}
					onChange={(e) => setEmail(e.target.value)}
					aria-label="Email to add"
					className="h-7"
				/>
				<select
					aria-label="Role"
					value={role}
					onChange={(e) => setRole(e.target.value as MailboxRole)}
					className="h-7 rounded-md border bg-transparent px-1 text-xs"
				>
					<option value="member">Member</option>
					<option value="owner">Owner</option>
					<option value="viewer">Viewer (read-only)</option>
				</select>
				<Button type="submit" size="sm" disabled={!email.trim() || save.isPending}>
					<UserPlus className="size-3.5" /> Add
				</Button>
			</form>
		</div>
	);
}

// ---- Mailbox snapshots -------------------------------------------------------

const BACKUP_STATUS: Record<MailboxBackup["status"], string> = {
	queued: "Queued",
	running: "Running",
	done: "Done",
	failed: "Failed",
};

function MailboxBackups({ mailbox }: { mailbox: Mailbox }) {
	const queryClient = useQueryClient();
	const key = adminKeys.backups(mailbox.id);
	const { data: backups } = useQuery<MailboxBackup[]>({
		queryKey: key,
		queryFn: () => apiFetch<MailboxBackup[]>(`/admin/mailboxes/${mailbox.id}/backups`),
		refetchInterval: (query) =>
			query.state.data?.some((backup) => backup.status === "queued" || backup.status === "running") ? 3000 : false,
	});
	const [deleting, setDeleting] = useState<MailboxBackup | null>(null);
	const [restoring, setRestoring] = useState<MailboxBackup | null>(null);
	const [restore, setRestore] = useState<ImportJob | null>(null);
	const refresh = () => {
		queryClient.invalidateQueries({ queryKey: key });
		queryClient.invalidateQueries({ queryKey: ["admin", "audit"] });
	};

	const create = useMutation({
		mutationFn: () => apiFetch<{ backup: MailboxBackup }>(`/admin/mailboxes/${mailbox.id}/backups`, { method: "POST" }),
		onSuccess: (result) => {
			toast(result.backup.status === "queued" ? "Snapshot queued." : "A snapshot is already running.");
			refresh();
		},
		onError: (err) => toast.error(err.message),
	});
	const startRestore = useMutation({
		mutationFn: (backup: MailboxBackup) =>
			apiFetch<ImportJob>(`/admin/mailboxes/${mailbox.id}/backups/${backup.id}/restore`, {
				method: "POST",
				body: JSON.stringify({ metadata: true }),
			}),
		onSuccess: (job) => {
			setRestore(job);
			refresh();
			toast("Restore started. Missing mail is added; existing mail is kept.");
		},
		onError: (err) => toast.error(`Couldn't restore: ${err.message}`),
	});
	const remove = useMutation({
		mutationFn: (backup: MailboxBackup) => apiFetch(`/admin/mailboxes/${mailbox.id}/backups/${backup.id}`, { method: "DELETE" }),
		onSuccess: () => {
			toast("Backup deleted.");
			refresh();
		},
		onError: (err) => toast.error(err.message),
	});

	// Restores are ordinary import jobs, so their progress is already exposed.
	const { data: restoreJob } = useQuery<ImportJob>({
		queryKey: ["admin", "restore", mailbox.id, restore?.id],
		queryFn: () => apiFetch<ImportJob>(`/mailboxes/${mailbox.id}/imports/${restore!.id}`),
		enabled: !!restore,
		refetchInterval: (query) =>
			query.state.data && (query.state.data.status === "queued" || query.state.data.status === "running") ? 2000 : false,
	});

	return (
		<div className="border-t bg-mail-canvas/50 px-9 py-3">
			<p className="text-muted-foreground mb-2 flex items-center gap-1.5 text-xs">
				<Download className="size-3.5" aria-hidden /> Point-in-time snapshots: messages as mbox plus settings, labels, filters,
				blocked senders and contacts. The schedule and retention are set in Advanced → Backups; Restores add missing mail and
				never delete newer mail.
			</p>
			<ul className="mb-3 flex flex-col gap-1">
				{backups?.length === 0 && <li className="text-muted-foreground text-sm">No snapshots yet.</li>}
				{backups?.map((backup) => (
					<li key={backup.id} className="flex flex-wrap items-center gap-2 text-sm">
						<span className="min-w-0 flex-1">
							<span className="font-medium">{formatFullDate(backup.createdAt)}</span>
							<span className="text-muted-foreground">
								{" "}
								· {backup.trigger === "scheduled" ? "automatic" : "manual"} · {BACKUP_STATUS[backup.status]}
								{backup.status === "done"
									? ` · ${backup.messageCount} message${backup.messageCount === 1 ? "" : "s"} · ${formatSize(backup.sizeBytes)}`
									: ""}
							</span>
							{backup.error && <span className="block text-xs text-red-700 dark:text-red-300">{backup.error}</span>}
						</span>
						{backup.status === "done" && (
							<>
								<Button variant="ghost" size="sm" asChild>
									<a href={apiFileUrl(`/admin/mailboxes/${mailbox.id}/backups/${backup.id}/download`)} download>
										<Download className="size-3.5" /> Download
									</a>
								</Button>
								<Button variant="ghost" size="sm" onClick={() => setRestoring(backup)}>
									Restore
								</Button>
							</>
						)}
						<Button
							variant="ghost"
							size="icon-xs"
							onClick={() => setDeleting(backup)}
							aria-label={`Delete snapshot from ${formatFullDate(backup.createdAt)}`}
						>
							<Trash2 className="size-3.5" />
						</Button>
					</li>
				))}
			</ul>
			<Button size="sm" variant="outline" onClick={() => create.mutate()} disabled={create.isPending}>
				<Plus className="size-3.5" /> {create.isPending ? "Queuing…" : "Back up now"}
			</Button>
			{restoreJob && restore && (
				<p className="text-muted-foreground mt-2 text-xs">
					Restoring the snapshot from {formatFullDate(restore.createdAt)}: {restoreJob.status}
					{restoreJob.imported ? ` · ${restoreJob.imported} message${restoreJob.imported === 1 ? "" : "s"} added` : ""}
					{restoreJob.skipped ? ` · ${restoreJob.skipped} already present` : ""}
					{restoreJob.error ? ` · ${restoreJob.error}` : ""}
				</p>
			)}
			<ConfirmDialog
				open={deleting !== null}
				onOpenChange={(open) => !open && setDeleting(null)}
				title="Delete this snapshot?"
				description="Its manifest and mbox are removed from R2. Messages already in the mailbox are not touched."
				confirmLabel="Delete snapshot"
				onConfirm={() => {
					remove.mutate(deleting!);
					setDeleting(null);
				}}
			/>
			<ConfirmDialog
				open={restoring !== null}
				onOpenChange={(open) => !open && setRestoring(null)}
				title={`Restore ${mailbox.address} from this snapshot?`}
				description="Messages already in the mailbox are kept; missing ones are added. Settings, labels, filters, blocked senders and contacts from the snapshot are applied too."
				confirmLabel="Restore"
				onConfirm={() => {
					startRestore.mutate(restoring!);
					setRestoring(null);
				}}
			/>
		</div>
	);
}

// ---- People and administrators ----------------------------------------------

function UsersSection() {
	const queryClient = useQueryClient();
	const { data } = useQuery({ queryKey: adminKeys.users, queryFn: () => apiFetch<DirectoryUsers>("/admin/users") });
	const refresh = () => void queryClient.invalidateQueries({ queryKey: adminKeys.users });
	const grant = useMutation({
		mutationFn: (email: string) => apiFetch(`/admin/users/${encodeURIComponent(email)}/admin`, { method: "POST" }),
		onSuccess: () => {
			toast("Administrator added.");
			refresh();
		},
		onError: (err) => toast.error(err.message),
	});
	const revoke = useMutation({
		mutationFn: (email: string) => apiFetch(`/admin/users/${encodeURIComponent(email)}/admin`, { method: "DELETE" }),
		onSuccess: () => {
			toast("Administrator removed.");
			refresh();
		},
		onError: (err) => toast.error(err.message),
	});
	return (
		<Section title="People" icon={Users}>
			<p className="text-muted-foreground mb-4 text-sm">
				Everyone with a mailbox role, an administrator entry, an API token or personal extension settings. An
				administrator manages every domain, mailbox and member. <code>ADMIN_EMAILS</code> entries stay administrators.
			</p>
			<ul className="divide-y rounded-lg border">
				{!data?.users.length && <li className="text-muted-foreground p-3 text-sm">No people yet.</li>}
				{data?.users.map((user: DirectoryUser) => (
					<li key={user.email} className="flex flex-wrap items-start gap-3 p-3 text-sm">
						<div className="min-w-0 flex-1">
							<div className="flex flex-wrap items-center gap-2">
								<span className="truncate font-medium">{user.email}</span>
								{user.bootstrapAdmin && <span className="rounded-full bg-muted px-2 py-0.5 text-xs">ADMIN_EMAILS</span>}
								{user.isAdmin && !user.bootstrapAdmin && <span className="rounded-full bg-primary/10 px-2 py-0.5 text-xs text-primary">Administrator</span>}
							</div>
							<p className="mt-1 text-xs text-muted-foreground">
								{user.mailboxes.length === 0
									? "No mailboxes."
									: user.mailboxes.map((mailbox) => `${mailbox.displayName} (${mailbox.role})`).join(", ")}
								{user.tokenCount > 0 && ` · ${user.tokenCount} API token${user.tokenCount === 1 ? "" : "s"}`}
								{user.lastTokenUsedAt && ` · last used ${formatRelativeShort(user.lastTokenUsedAt)}`}
							</p>
						</div>
						{!user.bootstrapAdmin && (
							<Button
								variant="outline"
								size="sm"
								disabled={grant.isPending || revoke.isPending}
								onClick={() => (user.isAdmin ? revoke.mutate(user.email) : grant.mutate(user.email))}
							>
								{user.isAdmin ? "Remove administrator" : "Make administrator"}
							</Button>
						)}
					</li>
				))}
			</ul>
		</Section>
	);
}

// ---- Backup and restore ------------------------------------------------------

// ---- Operations --------------------------------------------------------------

interface FailureRow {
	key: string;
	kind: string;
	title: string;
	detail: string;
	when: number;
	href?: string;
}

/** Optional Email Service event subscriptions, created with an operator API token. */
function DeliveryEventsSection() {
	const queryClient = useQueryClient();
	const status = useQuery({ queryKey: adminKeys.events, queryFn: () => apiFetch<EmailEventSetupStatus>("/admin/events") });
	const [results, setResults] = useState<EmailEventSubscriptionResult[] | null>(null);
	const subscribe = useMutation({
		mutationFn: () => apiFetch<{ results: EmailEventSubscriptionResult[] }>("/admin/events/subscribe", { method: "POST" }),
		onSuccess: (data) => {
			setResults(data.results);
			const errors = data.results.filter((result) => result.status === "error").length;
			if (errors) toast.error(`${errors} domain${errors === 1 ? "" : "s"} could not be subscribed.`);
			else toast.success("Sending domains are subscribed to delivery events.");
			void queryClient.invalidateQueries({ queryKey: adminKeys.events });
		},
		onError: (err) => toast.error(err.message),
	});
	const data = status.data;
	return (
		<Section title="Delivery events" icon={Webhook}>
			<p className="text-muted-foreground mb-4 text-sm">
				Email Service can publish <code>delivered</code>, <code>bounced</code>, <code>failed</code>, <code>rejected</code> and{" "}
				<code>complained</code> events to the queue. Each sending domain needs its own subscription.
			</p>
			{status.isPending ? (
				<p className="text-sm text-muted-foreground">Checking…</p>
			) : status.isError ? (
				<p className="text-sm text-destructive">Couldn't check delivery events: {status.error.message}</p>
			) : !data ? null : !data.configured ? (
				<div className="rounded-lg border p-3 text-sm">
					<p className="font-medium">Automatic setup is off</p>
					<p className="mt-1 text-muted-foreground">
						Set <code>EVENTS_SETUP_TOKEN</code> (Cloudflare API token with Queues Write and Zone Read) and{" "}
						<code>CLOUDFLARE_ACCOUNT_ID</code>. You can also subscribe each domain in the Cloudflare dashboard.
					</p>
					<p className="mt-2 text-xs text-muted-foreground">
						Token {data.tokenConfigured ? "set" : "missing"} · Account {data.accountConfigured ? "set" : "missing"}
					</p>
				</div>
			) : (
				<div className="grid gap-3">
					<p className="text-sm">
						Queue <code>{data.queueName}</code> {data.queueFound ? "found" : "not found"}.
						{data.error && <span className="text-destructive"> {data.error}</span>}
					</p>
					{data.subscriptions.length > 0 && (
						<ul className="divide-y rounded-lg border text-sm">
							{data.subscriptions.map((subscription) => (
								<li key={subscription.id} className="flex items-center gap-2 p-2.5">
									<span className="font-medium">{subscription.domain}</span>
									<span className="text-muted-foreground">{subscription.enabled ? "enabled" : "disabled"}</span>
								</li>
							))}
						</ul>
					)}
					<div>
						<Button onClick={() => subscribe.mutate()} disabled={subscribe.isPending || !data.queueFound}>
							{subscribe.isPending ? "Subscribing…" : "Subscribe sending domains"}
						</Button>
					</div>
					{results && (
						<ul className="divide-y rounded-lg border text-sm">
							{results.map((result) => (
								<li key={result.domain} className="flex flex-wrap items-center gap-2 p-2.5">
									<span className="font-medium">{result.domain}</span>
									<span
										className={cn(
											"rounded-full px-2 py-0.5 text-xs",
											result.status === "error" ? "bg-destructive/10 text-destructive" : "bg-muted",
										)}
									>
										{result.status}
									</span>
									<span className="text-muted-foreground">{result.detail}</span>
								</li>
							))}
						</ul>
					)}
				</div>
			)}
		</Section>
	);
}

function OperationsSection() {
	const queryClient = useQueryClient();
	const health = useQuery({ queryKey: adminKeys.systemHealth, queryFn: () => apiFetch<AdminHealth>("/admin/health") });
	const jobs = useQuery({ queryKey: adminKeys.jobs, queryFn: () => apiFetch<AdminJobs>("/admin/jobs") });
	const { data: mailboxes } = useQuery({ queryKey: adminKeys.mailboxes, queryFn: () => apiFetch<Mailbox[]>("/admin/mailboxes") });
	const busy = health.isFetching || jobs.isFetching;
	const addressOf = (id: string) => mailboxes?.find((mailbox) => mailbox.id === id)?.address ?? id;

	const refresh = () => {
		void queryClient.invalidateQueries({ queryKey: adminKeys.systemHealth });
		void queryClient.invalidateQueries({ queryKey: adminKeys.jobs });
	};

	const replay = useMutation({
		mutationFn: (id: string) => apiFetch<InboundReplayResult>(`/admin/inbound/${encodeURIComponent(id)}/replay`, { method: "POST" }),
		onSuccess: (result) => {
			if (result.status === "stored") toast("Message filed.");
			else if (result.status === "duplicate") toast("Message was already filed.");
			else toast.error(`Still not filed: ${result.error ?? "unknown error"}`);
			void queryClient.invalidateQueries({ queryKey: adminKeys.jobs });
		},
		onError: (err) => toast.error(err.message),
	});
	const [discarding, setDiscarding] = useState<string | null>(null);
	const discard = useMutation({
		mutationFn: (id: string) => apiFetch(`/admin/inbound/${encodeURIComponent(id)}`, { method: "DELETE" }),
		onSuccess: () => {
			toast("Message discarded.");
			void queryClient.invalidateQueries({ queryKey: adminKeys.jobs });
		},
		onError: (err) => toast.error(err.message),
	});

	const failures: FailureRow[] = [];
	if (jobs.data) {
		for (const backup of jobs.data.backups.failed) {
			failures.push({
				key: `backup-${backup.id}`,
				kind: "Backup",
				title: addressOf(backup.mailboxId),
				detail: backup.error ?? "The snapshot failed.",
				when: backup.createdAt,
				href: `/mail/${backup.mailboxId}/advanced`,
			});
		}
		for (const mailbox of jobs.data.imports.mailboxes) {
			for (const job of mailbox.rows) {
				if (job.status !== "failed") continue;
				failures.push({
					key: `import-${job.id}`,
					kind: "Import",
					title: `${mailbox.address} · ${job.filename}`,
					detail: job.error ?? "The import failed.",
					when: job.updatedAt,
					href: `/mail/${mailbox.mailboxId}/advanced`,
				});
			}
		}
		for (const mailbox of jobs.data.outbox.mailboxes) {
			for (const send of mailbox.rows) {
				failures.push({
					key: `outbox-${send.id}`,
					kind: "Send",
					title: `${mailbox.address} · ${send.subject || "(no subject)"}`,
					detail: send.error ?? "The send failed.",
					when: send.createdAt,
					href: `/mail/${mailbox.mailboxId}/drafts`,
				});
			}
		}
		for (const delivery of jobs.data.webhooks.failed) {
			failures.push({
				key: `webhook-${delivery.id}`,
				kind: "Webhook",
				title: delivery.endpointName,
				detail: `${delivery.type} · ${delivery.error ?? `HTTP ${delivery.responseStatus ?? "failed"}`}`,
				when: delivery.updatedAt,
			});
		}
		failures.sort((a, b) => b.when - a.when);
	}

	const pending = jobs.data
		? jobs.data.inbound.counts.pending +
			jobs.data.backups.counts.queued +
			jobs.data.backups.counts.running +
			jobs.data.imports.running +
			jobs.data.webhooks.counts.pending +
			jobs.data.outbox.queued
		: 0;
	const failed = jobs.data
		? jobs.data.inbound.counts.failed +
			jobs.data.backups.counts.failed +
			jobs.data.imports.failed +
			jobs.data.webhooks.counts.failed +
			jobs.data.outbox.failed
		: 0;

	return (
		<Section title="Operations" icon={Activity}>
			<div className="mb-4 flex items-start justify-between gap-3">
				<p className="text-muted-foreground text-xs">
					Background work, failures and service checks. Queue counts cover at most the first 50 mailboxes.
				</p>
				<Button variant="outline" size="sm" onClick={refresh} disabled={busy}>
					<RefreshCw className={cn("size-4", busy && "animate-spin")} /> Refresh
				</Button>
			</div>

			<div className="grid gap-4 text-sm sm:grid-cols-2">
				<div>
					<h3 className="mb-2 text-xs font-medium">Service checks</h3>
					{health.isPending && <p className="text-muted-foreground text-xs">Checking…</p>}
					{health.isError && <p className="text-muted-foreground text-xs">Health check failed: {health.error.message}</p>}
					{health.data && (
						<ul className="grid gap-1 text-xs">
							{health.data.checks.map((check) => (
								<li key={check.name} className="flex items-start gap-1.5">
									<span className={cn("mt-1 size-1.5 shrink-0 rounded-full", check.ok ? "bg-green-600" : "bg-red-600")} />
									<span>
										<span className="font-medium">{check.name}</span>{" "}
										<span className="text-muted-foreground">{check.detail}</span>
									</span>
								</li>
							))}
						</ul>
					)}
				</div>

				<div>
					<h3 className="mb-2 text-xs font-medium">Queues</h3>
					{jobs.isPending && <p className="text-muted-foreground text-xs">Loading…</p>}
					{jobs.isError && <p className="text-muted-foreground text-xs">Couldn't load jobs: {jobs.error.message}</p>}
					{jobs.data && (
						<ul className="grid gap-1 text-xs">
							<li>
								Inbound repairs: {jobs.data.inbound.counts.pending} pending, {jobs.data.inbound.counts.failed} failed
							</li>
							<li>
								Backups: {jobs.data.backups.counts.queued} queued, {jobs.data.backups.counts.running} running,{" "}
								{jobs.data.backups.counts.failed} failed
							</li>
							<li>
								Imports: {jobs.data.imports.running} running, {jobs.data.imports.failed} failed
							</li>
							<li>
								Webhooks: {jobs.data.webhooks.counts.pending} pending, {jobs.data.webhooks.counts.failed} failed
							</li>
							<li>
								Outbox: {jobs.data.outbox.queued} queued, {jobs.data.outbox.failed} failed
							</li>
						</ul>
					)}
				</div>
			</div>

			{jobs.data && jobs.data.inbound.failed.length > 0 && (
				<div className="mt-4 border-t pt-3">
					<h3 className="mb-1 text-xs font-medium">Inbound mail not filed</h3>
					<p className="text-muted-foreground mb-2 text-xs">
						Accepted from Email Routing, kept in R2, but the repair queue gave up. Replay after fixing the cause, or discard.
					</p>
					<ul className="grid gap-1 text-xs">
						{jobs.data.inbound.failed.map((row) => (
							<li key={row.id} className="flex items-center gap-2">
								<span className="min-w-0 flex-1">
									<span className="font-medium">{row.address ?? "Deleted mailbox"}</span>{" "}
									<span className="text-muted-foreground">{row.error ?? "Filing failed."}</span>
								</span>
								<span className="text-muted-foreground shrink-0">{formatRelativeShort(row.receivedAt)}</span>
								<Button
									variant="outline"
									size="sm"
									onClick={() => replay.mutate(row.id)}
									disabled={replay.isPending || discard.isPending}
								>
									Replay
								</Button>
								<Button
									variant="ghost"
									size="sm"
									onClick={() => setDiscarding(row.id)}
									disabled={replay.isPending || discard.isPending}
								>
									Discard
								</Button>
							</li>
						))}
					</ul>
					<ConfirmDialog
						open={discarding !== null}
						onOpenChange={(o) => !o && setDiscarding(null)}
						title="Discard this message?"
						description="Its raw copy is deleted from R2 and it cannot be recovered."
						confirmLabel="Discard"
						onConfirm={() => discard.mutate(discarding!)}
					/>
				</div>
			)}

			{jobs.data && (
				<div className="mt-4 border-t pt-3">
					<h3 className="mb-2 text-xs font-medium">Recent failures</h3>
					{pending === 0 && failed === 0 ? (
						<p className="text-muted-foreground text-xs">Nothing is queued, running or failed.</p>
					) : failures.length === 0 ? (
						<p className="text-muted-foreground text-xs">No failures to show.</p>
					) : (
						<ul className="grid gap-1 text-xs">
							{failures.slice(0, 8).map((failure) => (
								<li key={failure.key} className="flex items-baseline gap-2">
									<span className="text-muted-foreground w-16 shrink-0">{failure.kind}</span>
									<span className="min-w-0 flex-1">
										{failure.href ? (
											<Link to={failure.href} className="font-medium text-primary underline-offset-2 hover:underline">
												{failure.title}
											</Link>
										) : (
											<span className="font-medium">{failure.title}</span>
										)}{" "}
										<span className="text-muted-foreground">{failure.detail}</span>
									</span>
									<span className="text-muted-foreground shrink-0">{formatRelativeShort(failure.when)}</span>
								</li>
							))}
						</ul>
					)}
					{(jobs.data.imports.truncated || jobs.data.outbox.truncated) && (
						<p className="text-muted-foreground mt-2 text-xs">Only the first 50 mailboxes were checked.</p>
					)}
				</div>
			)}
		</Section>
	);
}

function BackupSection() {
	const invalidate = useInvalidateAll();
	const [backup, setBackup] = useState<BackupData | null>(null);
	const [filename, setFilename] = useState("");
	const [result, setResult] = useState<RestoreResult | null>(null);
	const [downloading, setDownloading] = useState(false);

	const restore = useMutation({
		mutationFn: ({ dryRun, data }: { dryRun: boolean; data: BackupData }) =>
			apiFetch<RestoreResult>("/admin/backup/restore", {
				method: "POST",
				body: JSON.stringify({ dryRun, backup: data }),
			}),
		onSuccess: (outcome) => {
			setResult(outcome);
			if (!outcome.dryRun) {
				toast("Backup restored.");
				setBackup(null);
				setFilename("");
				invalidate();
			}
		},
		onError: (err) => toast.error(`Couldn't restore the backup: ${err.message}`),
	});

	const download = async () => {
		setDownloading(true);
		try {
			const data = await apiFetch<BackupData>("/admin/backup");
			const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
			const url = URL.createObjectURL(blob);
			const link = document.createElement("a");
			link.href = url;
			link.download = `cfw-mailbox-backup-${new Date().toISOString().slice(0, 10)}.json`;
			link.click();
			URL.revokeObjectURL(url);
		} catch (err) {
			toast.error(`Couldn't build the backup: ${(err as Error).message}`);
		} finally {
			setDownloading(false);
		}
	};

	const summary = result?.summary;

	return (
		<Section title="Backup and restore" icon={Download}>
			<p className="text-muted-foreground mb-4 text-sm">
				A backup holds the directory: domains, mailboxes, aliases, members and webhook endpoints, with mailbox IDs kept so a restore
				reconnects to surviving mail. It does not hold mail bodies (export a mailbox as mbox), API tokens or personal settings.
				Webhook secrets stay sealed and need the same <code>ENCRYPTION_KEY</code> to be usable.
			</p>
			<div className="mb-4 flex flex-wrap items-center gap-2">
				<Button variant="outline" onClick={() => void download()} disabled={downloading}>
					<Download className="size-4" /> {downloading ? "Preparing…" : "Download backup"}
				</Button>
				<label className="inline-flex h-9 cursor-pointer items-center gap-2 rounded-md border bg-transparent px-4 text-sm font-medium hover:bg-muted">
					<Upload className="size-4" /> Choose a backup file
					<input
						type="file"
						accept="application/json,.json"
						className="sr-only"
						onChange={(event) => {
							const file = event.target.files?.[0];
							event.target.value = "";
							if (!file) return;
							if (file.size > 1_000_000) {
								toast.error("Backup files are read in one request; this one is over 1 MB.");
								return;
							}
							void file.text().then((text) => {
								try {
									const data = JSON.parse(text) as BackupData;
									setBackup(data);
									setFilename(file.name);
									setResult(null);
									restore.mutate({ dryRun: true, data });
								} catch {
									toast.error("That file isn't a JSON backup.");
								}
							});
						}}
					/>
				</label>
			</div>
			{filename && <p className="mb-2 text-sm">{filename}</p>}
			{summary && (
				<div className="rounded-lg border p-3 text-sm">
					<p className="font-medium">
						{result.dryRun ? "This is what would be added:" : "Added:"} {summary.domains} domain{summary.domains === 1 ? "" : "s"},{" "}
						{summary.mailboxes} mailbox{summary.mailboxes === 1 ? "" : "es"}, {summary.aliases} aliases, {summary.members} members,{" "}
						{summary.webhooks} webhooks.
					</p>
					<p className="text-muted-foreground mt-1 text-xs">
						{summary.skipped} entr{summary.skipped === 1 ? "y was" : "ies were"} already present or couldn't be restored.
					</p>
					{result.dryRun && backup && (
						<Button
							className="mt-3"
							size="sm"
							disabled={restore.isPending}
							onClick={() => restore.mutate({ dryRun: false, data: backup })}
						>
							Restore these items
						</Button>
					)}
				</div>
			)}
		</Section>
	);
}

// ---- Audit log ---------------------------------------------------------------

const AUDIT_LABELS: Record<AuditEntry["action"], string> = {
	"domain.added": "Added a domain",
	"domain.removed": "Removed a domain",
	"domain.catch_all": "Changed a domain's catch-all",
	"mailbox.created": "Created a mailbox",
	"mailbox.deleted": "Deleted a mailbox",
	"mailbox.renamed": "Renamed a mailbox",
	"mailbox.settings": "Changed mailbox settings",
	"mailbox.retention": "Ran mailbox retention",
	"mailbox.restored": "Restored a mailbox",
	"alias.created": "Added an alias",
	"alias.removed": "Removed an alias",
	"alias.renamed": "Renamed an alias",
	"member.added": "Changed a member",
	"member.removed": "Removed a member",
	"token.created": "Created an API token",
	"token.revoked": "Revoked an API token",
	"webhook.created": "Added a webhook",
	"webhook.updated": "Changed a webhook",
	"webhook.removed": "Removed a webhook",
	"webhook.secret_rotated": "Rotated a webhook secret",
	"webhook.tested": "Tested a webhook",
	"webhook.delivery_retried": "Retried a webhook delivery",
	"inbound.replayed": "Replayed an inbound message",
	"inbound.discarded": "Discarded an inbound message",
	"backup.created": "Created a snapshot",
	"backup.settings": "Changed the backup schedule",
	"backup.deleted": "Deleted a snapshot",
	"backup.downloaded": "Downloaded a backup",
	"backup.restored": "Restored a backup",
	"label.created": "Created a label",
	"label.updated": "Changed a label",
	"label.deleted": "Deleted a label",
	"thread.assigned": "Assigned a conversation",
	"filter.created": "Created a filter",
	"filter.updated": "Changed a filter",
	"filter.reordered": "Reordered filters",
	"filter.deleted": "Deleted a filter",
	"import.created": "Started an import upload",
	"import.started": "Began importing mail",
	"import.cancelled": "Cancelled an import",
	"mail.exported": "Exported mail",
	"mail.downloaded": "Downloaded a message",
	"admin.denied": "Refused an admin request",
	"admin.failed": "An admin request failed",
	"admin.granted": "Added an administrator",
	"admin.revoked": "Removed an administrator",
	"events.subscribed": "Subscribed sending domains to delivery events",
	"events.unsubscribed": "Removed a domain's delivery-event subscription",
};

interface AuditFilters {
	action: string;
	actor: string;
	q: string;
	since: string;
	until: string;
}

const EMPTY_AUDIT_FILTERS: AuditFilters = { action: "", actor: "", q: "", since: "", until: "" };

function auditParams(filters: AuditFilters): URLSearchParams {
	const params = new URLSearchParams({ limit: "250" });
	if (filters.action) params.set("action", filters.action);
	if (filters.actor.trim()) params.set("actor", filters.actor.trim());
	if (filters.q.trim()) params.set("q", filters.q.trim());
	const start = filters.since ? new Date(`${filters.since}T00:00:00`).getTime() : NaN;
	if (Number.isFinite(start)) params.set("since", String(start));
	const end = filters.until ? new Date(`${filters.until}T00:00:00`) : null;
	if (end && Number.isFinite(end.getTime())) params.set("until", String(end.getTime() + 86_400_000));
	return params;
}

function AuditSection() {
	const [draft, setDraft] = useState<AuditFilters>(EMPTY_AUDIT_FILTERS);
	const [applied, setApplied] = useState<AuditFilters>(EMPTY_AUDIT_FILTERS);
	const query = auditParams(applied).toString();
	const { data: entries } = useQuery({
		queryKey: adminKeys.audit(query),
		queryFn: () => apiFetch<AuditEntry[]>(`/admin/audit?${query}`),
	});
	const filtered = query !== auditParams(EMPTY_AUDIT_FILTERS).toString();

	return (
		<Section title="Activity log" icon={History}>
			<p className="text-muted-foreground mb-4 text-sm">
				Administrative changes, mailbox settings, labels, filters, imports and exports, downloads, webhook tests and failed admin
				requests. Tokens act for the person they belong to, and their ID is shown too. Mail bodies and secrets are never recorded.
			</p>
			<form
				className="mb-4 grid gap-2 sm:grid-cols-2 lg:grid-cols-3"
				onSubmit={(event) => {
					event.preventDefault();
					setApplied(draft);
				}}
			>
				<label className="flex flex-col gap-1 text-xs">
					Action
					<select
						value={draft.action}
						onChange={(event) => setDraft({ ...draft, action: event.target.value })}
						className="h-8 rounded-lg border bg-transparent px-2 text-sm"
						aria-label="Audit action"
					>
						<option value="">Any action</option>
						{AUDIT_ACTIONS.map((action) => (
							<option key={action} value={action}>
								{AUDIT_LABELS[action]}
							</option>
						))}
					</select>
				</label>
				<label className="flex flex-col gap-1 text-xs">
					Person or token
					<Input
						value={draft.actor}
						onChange={(event) => setDraft({ ...draft, actor: event.target.value })}
						placeholder="person@example.com"
						aria-label="Audit actor"
					/>
				</label>
				<label className="flex flex-col gap-1 text-xs">
					Target or detail
					<Input
						value={draft.q}
						onChange={(event) => setDraft({ ...draft, q: event.target.value })}
						placeholder="mailbox ID, address, filter…"
						aria-label="Audit search"
					/>
				</label>
				<label className="flex flex-col gap-1 text-xs">
					From
					<Input type="date" value={draft.since} onChange={(event) => setDraft({ ...draft, since: event.target.value })} />
				</label>
				<label className="flex flex-col gap-1 text-xs">
					To
					<Input type="date" value={draft.until} onChange={(event) => setDraft({ ...draft, until: event.target.value })} />
				</label>
				<div className="flex items-end gap-2">
					<Button type="submit" size="sm">
						Apply
					</Button>
					<Button
						type="button"
						size="sm"
						variant="ghost"
						onClick={() => {
							setDraft(EMPTY_AUDIT_FILTERS);
							setApplied(EMPTY_AUDIT_FILTERS);
						}}
					>
						Clear
					</Button>
				</div>
			</form>
			<div className="mb-3 flex flex-wrap items-center gap-2">
				<span className="text-muted-foreground text-xs">
					{entries?.length ?? 0} entr{entries?.length === 1 ? "y" : "ies"}
					{filtered ? " matching" : " (newest)"}
				</span>
				<Button variant="outline" size="sm" asChild>
					<a href={apiFileUrl(`/admin/audit/export?${query}&format=csv`)} download>
						<Download className="size-3.5" /> CSV
					</a>
				</Button>
				<Button variant="outline" size="sm" asChild>
					<a href={apiFileUrl(`/admin/audit/export?${query}&format=json`)} download>
						<Download className="size-3.5" /> JSON
					</a>
				</Button>
			</div>
			{entries?.length === 0 ? (
				<p className="text-muted-foreground text-sm">Nothing matches.</p>
			) : (
				<ul className="divide-y rounded-lg border">
					{entries?.map((entry) => (
						<li key={entry.id} className="flex flex-wrap items-baseline gap-x-2 gap-y-1 p-3 text-sm">
							<span className="font-medium">{AUDIT_LABELS[entry.action] ?? entry.action}</span>
							<span className="min-w-0 truncate font-mono text-xs text-muted-foreground">{entry.target}</span>
							<span className="ml-auto text-xs text-muted-foreground" title={new Date(entry.createdAt).toLocaleString()}>
								{formatRelativeShort(entry.createdAt)}
							</span>
							<span className="w-full text-xs text-muted-foreground">
								{entry.actor}
								{entry.actorKind === "token" && entry.actorToken ? ` via token ${entry.actorToken}` : ""}
								{entry.detail && Object.keys(entry.detail).length ? ` — ${Object.entries(entry.detail).map(([k, v]) => `${k}: ${String(v)}`).join(", ")}` : ""}
							</span>
						</li>
					))}
				</ul>
			)}
		</Section>
	);
}
