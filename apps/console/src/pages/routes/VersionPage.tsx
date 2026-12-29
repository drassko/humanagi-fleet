import { DataTable, Field, Notice, Select } from "@humanagi/design-system";
import { useQuery } from "@tanstack/react-query";
import { Link, useParams } from "@tanstack/react-router";
import { Route as RouteIcon } from "lucide-react";
import { useState } from "react";
import { mapsKey, useWatchSites } from "../../shell/LiveProvider";
import { ShellPage } from "../../shell/states/states";
import { mapsApi } from "../maps/maps-api";
import { peopleApi } from "../people-api";
import { siteTime } from "../maps/MapsPage";
import { lengthText, reasonText, routesApi, timeText } from "./routes-api";
import { ValidityTag } from "./RoutesPage";

/**
 * A published route version (F-17a TP §7; plan item 20): its stops and legs,
 * and its validity on the site's current map version (or any version picked),
 * with the reasons a re-plan is needed or the note a speed change left.
 */
export function VersionPage() {
  const params: Record<string, string | undefined> = useParams({ strict: false });
  const siteId = params["siteId"] ?? "";
  const routeId = params["routeId"] ?? "";
  const number = Number(params["n"] ?? "0");
  useWatchSites([siteId]);
  const version = useQuery({
    queryKey: ["routes", siteId, routeId, "version", number],
    queryFn: () => routesApi.version(siteId, routeId, number),
  });
  const route = useQuery({
    queryKey: ["routes", siteId, routeId, "route"],
    queryFn: () => routesApi.route(siteId, routeId),
  });
  const maps = useQuery({ queryKey: mapsKey(siteId), queryFn: () => mapsApi.listMaps(siteId) });
  const sites = useQuery({ queryKey: ["sites", "all"], queryFn: () => peopleApi.sites() });
  const timeZone = sites.data?.items.find((x) => x.id === siteId)?.timezone ?? "UTC";
  const versions = (maps.data?.maps ?? []).flatMap((m) => m.versions.map((v) => v.number));
  const [picked, setPicked] = useState<number | null>(null);
  const other = useQuery({
    queryKey: ["routes", siteId, routeId, "validity", number, picked ?? 0],
    queryFn: () => routesApi.validity(siteId, routeId, number, picked ?? 0),
    enabled: picked !== null,
  });
  const v = version.data;
  const validity = picked === null ? (v?.validity ?? null) : (other.data ?? null);

  return (
    <ShellPage title={`${route.data?.name ?? "Route"} · r${number}`}>
      <p className="text-small text-hf-secondary">
        <Link className="text-hf-accent underline" to={`/routes/${siteId}`}>
          Routes
        </Link>
        {" · "}
        <Link className="text-hf-accent underline" to={`/routes/${siteId}/${routeId}`}>
          Open the planner
        </Link>
      </p>
      {v === undefined ? (
        <p role="status" className="text-body text-hf-secondary">
          Loading the route version…
        </p>
      ) : (
        <>
          <dl className="grid grid-cols-2 gap-2 text-body text-hf-primary sm:grid-cols-4">
            <div>
              <dt className="text-label text-hf-secondary uppercase">Planned on</dt>
              <dd className="font-data text-data">map version {v.mapVersion}</dd>
            </div>
            <div>
              <dt className="text-label text-hf-secondary uppercase">Length</dt>
              <dd className="font-data text-data">{lengthText(v.lengthM)}</dd>
            </div>
            <div>
              <dt className="text-label text-hf-secondary uppercase">Travel time</dt>
              <dd className="font-data text-data">{timeText(v.timeS)}</dd>
            </div>
            <div>
              <dt className="text-label text-hf-secondary uppercase">Published</dt>
              <dd className="font-data text-data">
                {siteTime(v.publishedAt, timeZone)} · {v.publishedBy.name ?? "someone"}
              </dd>
            </div>
          </dl>
          <section aria-label="Validity" className="flex flex-col gap-2">
            <h2 className="text-h2 text-hf-primary">Validity</h2>
            <div className="max-w-xs">
              <Field label="On map version">
                <Select
                  options={versions.map((n) => ({ value: String(n), label: `Version ${n}` }))}
                  value={picked === null ? null : String(picked)}
                  onValueChange={(n) => setPicked(Number(n))}
                  placeholder="The current version"
                />
              </Field>
            </div>
            <div>
              <ValidityTag validity={validity} />
              {validity?.detail !== undefined ? (
                <span className="ml-2 text-small text-hf-secondary">{validity.detail}</span>
              ) : null}
            </div>
            {validity !== null && validity.reasons.length > 0 ? (
              <Notice tone="info" title="Re-plan this route before it is dispatched">
                <ul>
                  {validity.reasons.map((r, i) => (
                    <li key={`${r.code}-${i}`}>{reasonText(r)}</li>
                  ))}
                </ul>
              </Notice>
            ) : null}
            {validity !== null
              ? validity.notes.map((n) => (
                  <Notice
                    key="speed"
                    tone="info"
                    title={`Speed changed on ${n.hops.length} hop${n.hops.length === 1 ? "" : "s"}; travel time ${timeText(n.timeBefore)} → ${timeText(n.timeAfter)}`}
                  />
                ))
              : null}
          </section>
          <section aria-label="Legs" className="flex flex-col gap-2">
            <h2 className="text-h2 text-hf-primary">Legs</h2>
            <DataTable
              columns={[
                {
                  key: "n",
                  header: "Leg",
                  cell: (l) => (v.legs ?? []).indexOf(l) + 1,
                  mono: true,
                  align: "end",
                },
                { key: "from", header: "From node", cell: (l) => l.from, mono: true, align: "end" },
                { key: "to", header: "To node", cell: (l) => l.to, mono: true, align: "end" },
                {
                  key: "anchors",
                  header: "Anchors",
                  cell: (l) => l.anchors.join(", "),
                  mono: true,
                },
                {
                  key: "length",
                  header: "Length",
                  cell: (l) => lengthText(l.lengthM),
                  mono: true,
                  align: "end",
                },
                {
                  key: "time",
                  header: "Travel time",
                  cell: (l) => timeText(l.timeS),
                  mono: true,
                  align: "end",
                },
              ]}
              rows={v.legs ?? []}
              getRowId={(l) => `${l.from}-${l.to}-${(v.legs ?? []).indexOf(l)}`}
              empty={{ icon: RouteIcon, title: "No legs" }}
            />
          </section>
        </>
      )}
    </ShellPage>
  );
}
