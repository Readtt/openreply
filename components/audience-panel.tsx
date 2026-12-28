"use client";

/**
 * Where People Are
 *
 * The countries, cities and ages of the people an account reached in the last
 * 30 days, next to those of its followers.
 */

import { useI18n } from "@/lib/i18n/provider";
import type { Audience } from "@/lib/reports/audience";

const GROUPS = [
  { key: "countries", label: "Country" },
  { key: "cities", label: "City" },
  { key: "ages", label: "Age" },
] as const;

export default function AudiencePanel({ audience }: { audience: Audience }) {
  const { t, locale } = useI18n();
  const { reached, followers, why } = audience;
  const main = reached ?? followers;
  const countries = new Intl.DisplayNames(locale, { type: "region" });
  const percent = (share: number | undefined) =>
    share === undefined ? "—" : `${share.toLocaleString(locale)}%`;
  const reasons = [...new Set([why.reached, why.followers])].filter(
    (reason) => reason !== null
  );

  return (
    <div className="panel rounded p-4 sm:p-6">
      <h2 className="text-sm font-semibold text-foreground">
        {t("Where people are")}
      </h2>
      {main && (
        <div className="mt-4 grid gap-6 lg:grid-cols-3">
          {GROUPS.map(({ key, label }) => (
            <table key={key} className="w-full self-start text-sm">
              <thead>
                <tr className="border-b border-border text-left text-xs uppercase tracking-wide text-zinc-500">
                  <th className="py-2 pr-3 font-medium">{t(label)}</th>
                  {reached && (
                    <th className="px-3 py-2 text-right font-medium">
                      {t("Reach, 30 days")}
                    </th>
                  )}
                  {followers && (
                    <th className="py-2 pl-3 text-right font-medium">
                      {t("Followers")}
                    </th>
                  )}
                </tr>
              </thead>
              <tbody>
                {Object.keys(main[key])
                  .slice(0, 8)
                  .map((name) => (
                    <tr key={name} className="border-b border-border last:border-0">
                      <td className="py-2 pr-3 text-foreground">
                        {key === "countries" ? countries.of(name) : name}
                      </td>
                      {reached && (
                        <td className="px-3 py-2 text-right text-muted">
                          {percent(reached[key][name])}
                        </td>
                      )}
                      {followers && (
                        <td className="py-2 pl-3 text-right text-muted">
                          {percent(followers[key][name])}
                        </td>
                      )}
                    </tr>
                  ))}
              </tbody>
            </table>
          ))}
        </div>
      )}
      {reasons.map((reason) => (
        <p key={reason} className="mt-2 text-sm text-muted">
          {t(reason)}
        </p>
      ))}
    </div>
  );
}
