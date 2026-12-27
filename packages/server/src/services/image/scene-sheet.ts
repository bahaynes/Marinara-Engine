// custom-mods: the Illustrator's writer fills in a scene sheet and this module writes the image prompt (D-073).
// A local writer asked for a finished prompt got the moment wrong and left pose, face or clothes unsaid, and an edit
// model copies whatever is unsaid from the reference picture.
import type { AgentContext, ChatMode } from "@marinara-engine/shared";
import { isRecord, trimmedStringOrEmpty } from "../../utils/large-json.js";
import { illustratorPromptTemplateOwnsComposition } from "./illustrator-references.js";

const SCENE_SHEET_MEMORY_KEY = "_illustratorSceneSheet";
/** Ben's cap for one illustration (2026-11-19): the fourth reference slot belongs to the place. */
const SCENE_SHEET_MAX_PEOPLE = 3;
const MAX_PROPS = 4;

type SheetPerson = Record<
  "name" | "looks" | "position" | "body" | "gaze" | "expression" | "hands" | "details" | "clothes",
  string
>;
export type SceneSheet = Record<"moment" | "place" | "light" | "camera" | "angle" | "contact", string> & {
  props: string[];
  people: SheetPerson[];
};

const SHEET_RULES = `Pick ONE instant from the latest reply that is worth drawing: the strongest gesture or reaction, not a summary. Earlier messages only tell you where people are and what they hold.
You fill in a scene sheet for an illustrator who has not read the story. You do not write an image prompt.
- moment_quote, where_quote and each person's quote are copied word for word from the story. Every other field must agree with them.
- Only what a camera sees at that instant: no sounds, smells, thoughts, history, or feelings that do not show.
- Use plain literal words. A blush is "blushing cheeks", never "ears tipped red". Leave out dirt, stickiness, scratches and other small marks.
- people: at most ${SCENE_SHEET_MAX_PEOPLE}, only those who matter to the instant and are still there, by the exact names of their cards. "I" and "you" in the story are {{user}}.
- position: where in the room and next to whom. It carries over from earlier messages until the story moves them; where_quote is the last line that says where they sit or stand. People who touch are at the same spot.
- body: posture only. gaze: the ONE thing or person they look at. expression: eyes and mouth. hands: what each hand does or holds.
- details: visible story details on this person that their card does not show, or "none".
- clothes: "unchanged" unless the story says they changed clothes; then the whole outfit they wear now.
- looks: "" for __KNOWN__, who have a picture. For anyone else in people it is required: man or woman, age, hair colour and length, and each garment with its colour, from the story or else a plain choice unlike everyone else here ("woman in her twenties, short black hair, green hoodie, grey jeans"), never "casual clothes".
- contact: who touches whom, which body part on which body part, or "none".
- place: the room or spot. light: one light source and its direction. props: up to ${MAX_PROPS} visible objects from the story.
- Where the story does not say, choose something plain that fits; never contradict the story.`;

const SHEET_FIELDS = `"moment_quote": "", "moment": "", "where_quote": "", "place": "", "light": "", "props": [""],
  "camera": "close-up|medium shot|wide shot", "angle": "eye level|low angle|high angle|from the side|over the shoulder",
  "aspectRatio": "landscape|portrait|square",
  "people": [{"name": "", "quote": "", "position": "", "body": "", "gaze": "", "expression": "", "hands": "", "details": "", "clothes": "", "looks": ""}],
  "contact": ""`;

const AUTOMATIC_SHEET_TEMPLATE = `Fill in a scene sheet only when the latest reply contains a visually important moment: dramatic action, key emotion, major reveal, transformation, important location, or a newly described character. Otherwise set shouldGenerate false and leave the other fields empty.
Independently set generateBackground true only when an <illustrator_background_generation enabled="true"> block is present and the latest scene enters a meaningfully different reusable location. Otherwise keep it false.
${SHEET_RULES}
Return one JSON object only, no markdown:
{
  "shouldGenerate": boolean, "generateBackground": boolean, "reason": "why generate or why not",
  ${SHEET_FIELDS}
}`;

export const MANUAL_SCENE_SHEET_PROMPT = `The user already pressed Illustration, so always fill in the sheet; ignore shouldGenerate and generateBackground above.
An explicit request in the user's message decides the instant and who is in it.
Return one JSON object only, no markdown:
{
  "reason": "brief description of the chosen moment",
  ${SHEET_FIELDS}
}`;

/** The chat's switch, as an agent setting. A comic, manga or lettering prompt mode keeps its own format. */
export function sceneSheetSettings(
  agent: { settings: Record<string, unknown>; promptTemplate: string },
  chatMode: ChatMode | string,
  chatMeta: Record<string, unknown>,
): Record<string, unknown> {
  if (chatMode !== "roleplay" || chatMeta.illustratorSceneSheet !== true) return agent.settings;
  if (illustratorPromptTemplateOwnsComposition(agent.promptTemplate, "natural")) return agent.settings;
  return { ...agent.settings, sceneSheet: true };
}

/**
 * Turns the sheet on for one writer call. Style and the connection's prompt instructions are for a writer of prompts,
 * so they stay out; code adds the style. NovelAI captions and layout boxes have their own contract and win.
 */
export function withSceneSheetContext(
  context: AgentContext,
  settings: Record<string, unknown> | undefined,
): AgentContext {
  if (settings?.sceneSheet !== true) return context;
  if (trimmedStringOrEmpty(context.memory._illustratorCharacterPromptInstruction)) return context;
  const {
    _illustratorImageStyleInstruction: _style,
    _imagePromptInstructions: _instructions,
    ...memory
  } = context.memory;
  return { ...context, memory: { ...memory, [SCENE_SHEET_MEMORY_KEY]: true } };
}

export function sceneSheetActive(context: Pick<AgentContext, "memory">): boolean {
  return context.memory?.[SCENE_SHEET_MEMORY_KEY] === true;
}

export function sceneSheetTemplate(
  template: string,
  context: Pick<AgentContext, "memory" | "characters" | "persona">,
): string {
  if (!sceneSheetActive(context) || !template.includes('"shouldGenerate"')) return template;
  // Left to guess who has a card, a local writer guessed wrong.
  const known = [...context.characters.map((character) => character.name), context.persona?.name].filter(Boolean);
  return AUTOMATIC_SHEET_TEMPLATE.replace("__KNOWN__", () => known.join(", ") || "nobody");
}

const clean = (value: unknown) =>
  trimmedStringOrEmpty(value)
    .replace(/\s+/gu, " ")
    .replace(/[.;,\s]+$/u, "");
const said = (value: string) => (/^(?:none|n\/a|unknown|null)$/iu.test(value) ? "" : value);
const capital = (value: string) => value.charAt(0).toUpperCase() + value.slice(1);
const FOLDED = /[.,;]?\s*\b(gaze|eyes|expression|face|hands|details|props|clothes|looks|tail|ears)\s*:\s*/iu;
/** Writers fold the neighbouring fields into one ("hunched. Gaze: at the card. Hands: ..."); each is said once. */
const ownField = (value: string) => clean(value.split(FOLDED)[0]);
/** The folded-in fields under their own names: they often hold the only word on a face or a hand. */
function unfold(person: Record<string, unknown>): Record<string, unknown> {
  const found: Record<string, unknown> = {};
  for (const key of ["position", "body"]) {
    const parts = trimmedStringOrEmpty(person[key]).split(FOLDED);
    for (let index = 1; index < parts.length; index += 2) {
      const label = parts[index]!.toLowerCase();
      const name = label === "eyes" ? "gaze" : label === "face" ? "expression" : label;
      found[name] ??= parts[index + 1];
    }
  }
  const filled = Object.entries(person).filter(([, value]) => said(clean(value)));
  return { ...found, ...Object.fromEntries(filled) };
}
/** Small marks are drawn as wounds, and reddened ears as horns, whatever the writer was told. */
const DRAWN_WRONG =
  /\b(?:sticky|residue|scratch\w*|scars?|stain\w*|smudge\w*)\b|\b(?:red|redden\w*|pink|flush\w*)\b.*\bears?\b|\bears?\b.*\b(?:red|redden\w*|pink|flush\w*)\b/iu;
/** A bare "fox ears" says nothing the picture does not, and was drawn as a second pair in a bag. */
const BARE_BODY_PART =
  /^(?:\p{L}+\s+){0,2}(?:ears?|tail|fur|muzzle|snout|paws?|horns?|wings?)(?:\s+and\s+(?:ears?|tail|fur|muzzle|snout|paws?|horns?|wings?))?$/iu;
const drawable = (value: string) =>
  value
    .split(/\s*[,;]\s*/u)
    .filter((detail) => detail && !DRAWN_WRONG.test(detail) && !BARE_BODY_PART.test(detail))
    .join(", ");
/** Two targets drew the looked-at object in the other person's mouth, so only the first is kept. */
const oneTarget = (value: string) =>
  clean(value.replace(/\bbetween\s+(.+?)\s+and\s+.+$/iu, "at $1").split(/,|;|\s+(?:and|then)\s+/iu)[0]);

const mentions = (text: string, noun: string) =>
  new RegExp(
    `(?<![\\p{L}\\p{N}])${noun.replace(/s$/iu, "").replace(/[^\p{L}\p{N}]/gu, "\\$&")}s?(?![\\p{L}\\p{N}])`,
    "iu",
  ).test(text);
/** "bag of chips" is a bag, "capacitor in a can" a capacitor and a can. */
const nounsOf = (thing: string) =>
  thing
    .split(/\s+in\s+/iu)
    .map((part) =>
      part
        .split(/\s+(?:of|on|with|from|for)\s+/iu)[0]!
        .split(" ")
        .at(-1)!,
    )
    .filter(Boolean);
const posture = (person: SheetPerson) => [person.position, person.body, person.hands].join(" ");

/** Whatever is said twice is drawn twice: a second tail, a second pair of goggles on the bench. */
function sayOnce(sheet: SceneSheet): SceneSheet {
  const people = sheet.people.map((person) => ({
    ...person,
    details: person.details
      .split(", ")
      .filter(
        (detail) => detail.split(" ").length > 2 || !nounsOf(detail).some((noun) => mentions(posture(person), noun)),
      )
      .join(", "),
  }));
  const worn = people.map((person) => `${posture(person)} ${person.details}`).join(" ");
  const props = sheet.props.filter((prop) => !nounsOf(prop).some((noun) => mentions(worn, noun)));
  return { ...sheet, people, props: props.slice(0, MAX_PROPS) };
}

function readSceneSheet(data: Record<string, unknown>): SceneSheet | null {
  if (!Array.isArray(data.people) || !("place" in data || "moment" in data)) return null;
  const field = (record: Record<string, unknown>, key: string) => said(clean(record[key]));
  const names = new Set<string>();
  const people = data.people
    .filter(isRecord)
    .map(unfold)
    .map((person) => ({
      name: field(person, "name"),
      looks: drawable(field(person, "looks")),
      position: ownField(field(person, "position")),
      body: ownField(field(person, "body")),
      gaze: oneTarget(field(person, "gaze")),
      expression: drawable(ownField(field(person, "expression"))),
      hands: field(person, "hands"),
      details: drawable(field(person, "details")),
      clothes: /^(?:unchanged|same\b)/iu.test(field(person, "clothes")) ? "" : field(person, "clothes"),
    }))
    .filter((person) => {
      const key = person.name.toLowerCase();
      if (!key || names.has(key)) return false;
      names.add(key);
      return true;
    })
    .slice(0, SCENE_SHEET_MAX_PEOPLE);
  return sayOnce({
    moment: field(data, "moment"),
    place: ownField(field(data, "place")),
    light: field(data, "light"),
    camera: field(data, "camera") || "medium shot",
    angle: field(data, "angle") || "eye level",
    contact: field(data, "contact"),
    props: (Array.isArray(data.props) ? data.props : []).map((prop) => said(clean(prop))).filter(Boolean),
    people,
  });
}

/** Plain names throughout; the reference step turns the ones with a picture into "image N". */
export function buildSceneSheetPrompt(sheet: SceneSheet): string {
  const names = sheet.people.map((person) => person.name);
  const cast =
    names.length > 1
      ? `, ${names.slice(0, -1).join(", ")} and ${names.at(-1)} together in one picture`
      : names.length
        ? `, ${names[0]} alone in the picture`
        : ", nobody in the picture";
  // "Mira's bedroom" would become "image 1's bedroom" and put her face on the wall.
  const place = sheet.place.replace(/^(?:\p{Lu}[\p{L}\p{N}-]*\s+){0,2}\p{Lu}[\p{L}\p{N}-]*['’]s\s+/u, "");
  const people = sheet.people.map((person) => {
    const staging = [person.position, person.body].filter(Boolean).join("; ");
    return [
      `${person.name}: ${staging || "in the scene"}.`,
      person.gaze && `Eyes: ${person.gaze}.`,
      person.expression && `Face: ${person.expression}.`,
      person.hands && `Hands: ${person.hands}.`,
      person.details && `Visible details: ${person.details}.`,
      person.clothes && `Wearing ${person.clothes.replace(/^(?:wearing|wears)\s+/iu, "")}.`,
    ]
      .filter(Boolean)
      .join(" ");
  });
  return [
    `${capital(sheet.camera)}, ${sheet.angle}${cast}, filling the frame.`,
    ...people,
    sheet.contact && `${capital(sheet.contact)}.`,
    place && `Setting: ${place}.`,
    sheet.props.length && `In view: ${sheet.props.join(", ")}.`,
    sheet.light && `Light: ${sheet.light}.`,
  ]
    .filter(Boolean)
    .join(" ");
}

/** A filled-in sheet becomes the `prompt` and `characters` every reader of an Illustrator result expects. */
export function foldSceneSheet<T>(data: T): T {
  if (!isRecord(data) || trimmedStringOrEmpty(data.prompt)) return data;
  const sheet = readSceneSheet(data);
  if (!sheet) return data;
  const { people: _people, ...rest } = data;
  const empty = data.shouldGenerate === false || (!sheet.people.length && !sheet.place);
  return {
    ...rest,
    prompt: empty ? "" : buildSceneSheetPrompt(sheet),
    style: "",
    characters: sheet.people.map((person) => person.name),
    aspectRatio: trimmedStringOrEmpty(data.aspectRatio) || "landscape",
    reason: trimmedStringOrEmpty(data.reason) || sheet.moment,
    sceneSheet: sheet,
  } as T;
}

/** An answer that is neither a sheet, a prompt nor a "no": the writer is asked again instead of drawing nothing. */
export function sceneSheetAnswerIncomplete(settings: Record<string, unknown>, data: unknown): boolean {
  return (
    settings.sceneSheet === true &&
    isRecord(data) &&
    data.shouldGenerate !== false &&
    !trimmedStringOrEmpty(data.prompt)
  );
}

export function readFoldedSceneSheet(data: Record<string, unknown>): SceneSheet | null {
  return isRecord(data.sceneSheet) && Array.isArray(data.sceneSheet.people) ? (data.sceneSheet as SceneSheet) : null;
}

/**
 * What the pictures are for, once it is known who has one. A person's clothes come from their picture unless the sheet,
 * the Character Tracker's outfit line (in `castText`) or a separate outfit picture says otherwise. Someone without a
 * picture is drawn as a twin of someone who has one, unless the text says they are another person and what they look like.
 */
export function sceneSheetReferenceText(args: {
  sheet: SceneSheet;
  referenceNames: readonly string[];
  castText: readonly string[];
  hasLocationPicture: boolean;
}): string {
  const key = (name: string) => name.toLowerCase().trim();
  const picturesOf = (name: string) =>
    args.referenceNames.filter((reference) => {
      const owner = ` ${key(reference.replace(/\s*\((?:form|outfit)\b.*$/iu, ""))} `;
      const wanted = ` ${key(name)} `;
      return owner.includes(wanted) || wanted.includes(owner);
    }).length;
  const dressed = args.castText.join("\n").toLowerCase();
  const clothes = args.sheet.people
    .filter(
      (person) => !person.clothes && !dressed.includes(`${key(person.name)} wears `) && picturesOf(person.name) === 1,
    )
    .map((person) => `${person.name} wears the same clothes as in reference ${person.name}.`);
  const pictured = args.sheet.people.filter((person) => picturesOf(person.name) > 0).map((person) => person.name);
  const others = args.sheet.people
    .filter((person) => !pictured.includes(person.name))
    .map((person) => {
      const looks = dressed.includes(key(person.name)) ? "" : person.looks;
      if (!pictured.length) return looks && `${person.name} is ${looks}.`;
      return `${person.name} is a different person from ${pictured.join(" and ")}, with another face, hair and clothes${looks && `: ${looks}`}.`;
    });
  return [
    ...clothes,
    ...others,
    args.hasLocationPicture && "The place looks like [[location]].",
    args.referenceNames.length &&
      `The poses${args.hasLocationPicture ? " and faces" : ", faces and room"} come from this text, not from the reference pictures.`,
  ]
    .filter(Boolean)
    .join(" ");
}
