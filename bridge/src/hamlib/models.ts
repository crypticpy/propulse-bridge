/**
 * Hamlib radio and rotator model lists, parsed from `rigctl -l` and
 * `rotctl -l` (#5063), which print the same table.
 *
 * Hamlib prints one fixed-width row per backend under a header naming the
 * columns (`Rig #  Mfg  Model  Version  Status  Macro`; `Rot #` for
 * rotators). Column starts are read from the header rather than hard-coded,
 * so older Hamlib builds without the Macro column parse the same way.
 */

export interface HamlibModel {
  /** Hamlib model number, the value passed to `rigctld -m` */
  id: number;
  manufacturer: string;
  model: string;
  /** Backend version string, e.g. "20250517.14" */
  version: string;
  /** Hamlib's maturity for this backend: Stable, Beta, Alpha, Untested… */
  status: string;
  /** RIG_MODEL_* constant, when this Hamlib build prints it */
  macro?: string;
}

const COLUMNS = ["Mfg", "Model", "Version", "Status", "Macro"] as const;

function columnStarts(header: string): Map<string, number> | null {
  const starts = new Map<string, number>();
  for (const name of COLUMNS) {
    const match = new RegExp(`\\b${name}\\b`).exec(header);
    if (match) starts.set(name, match.index);
  }
  for (const required of ["Mfg", "Model", "Version", "Status"]) {
    if (!starts.has(required)) return null;
  }
  return starts;
}

/** Parse `rigctl -l` or `rotctl -l` output. Rows that do not fit the header are skipped. */
export function parseRigctlModelList(output: string): HamlibModel[] {
  const lines = output.split(/\r?\n/);
  const headerIndex = lines.findIndex((line) => /^\s*(Rig|Rot) #/.test(line));
  if (headerIndex < 0) return [];
  const starts = columnStarts(lines[headerIndex]);
  if (!starts) return [];

  const ordered = [...starts.entries()].sort((a, b) => a[1] - b[1]);
  const field = (line: string, name: string): string => {
    const i = ordered.findIndex(([n]) => n === name);
    if (i < 0) return "";
    const from = ordered[i][1];
    const to = i + 1 < ordered.length ? ordered[i + 1][1] : line.length;
    return line.slice(from, to).trim();
  };

  const models: HamlibModel[] = [];
  for (const line of lines.slice(headerIndex + 1)) {
    const idText = line.slice(0, starts.get("Mfg")).trim();
    if (!/^\d+$/.test(idText)) continue;
    const id = Number(idText);
    const manufacturer = field(line, "Mfg");
    const model = field(line, "Model");
    const version = field(line, "Version");
    const status = field(line, "Status");
    if (!version || !status) continue;
    const macro = field(line, "Macro");
    models.push({
      id,
      manufacturer,
      // A few backends (FLRig, …) leave Model empty and name themselves in Mfg.
      model: model || manufacturer,
      version,
      status,
      ...(macro ? { macro } : {}),
    });
  }
  return models;
}
