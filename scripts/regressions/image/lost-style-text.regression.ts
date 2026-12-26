// Fork: a prose profile's Style text reaches the image when the writer pasted it (and it was removed) or left it out.
import assert from "node:assert/strict";
import {
  compileImagePrompt,
  removeCopiedPromptGuidance,
} from "../../../packages/shared/src/utils/image-prompt-compiler.js";
import { createDefaultImageStyleProfileSettings } from "../../../packages/shared/src/constants/image-style-profiles.js";
import { profileStyleTextStillNeeded } from "../../../packages/server/src/services/image/illustrator-references.js";

const styleText = "Hand-inked fantasy illustration with bold clean outer contours and flat colour fields.";
const styleProfiles = createDefaultImageStyleProfileSettings();
const prose = { ...styleProfiles.profiles.find((profile) => profile.promptMode === "natural")!, styleText };
styleProfiles.profiles = styleProfiles.profiles.map((profile) => (profile.id === prose.id ? prose : profile));
const compile = (writerField: string) => {
  const writerStyle = removeCopiedPromptGuidance(writerField, [styleText], { allowEmpty: true, promptMode: "natural" });
  return compileImagePrompt({
    kind: "illustration",
    prompt: "A fox leans on a workbench.",
    generatedStyle: writerStyle,
    styleProfiles,
    styleProfileId: prose.id,
    omitProfileStyleText: !profileStyleTextStillNeeded(writerStyle, "natural"),
  }).prompt;
};

for (const [writerField, why] of [
  [styleText, "pasted, so removed as copied"],
  ["", "left empty by the template"],
] as const) {
  assert.equal(compile(writerField).split("Hand-inked fantasy illustration").length, 2, why);
}
assert.doesNotMatch(compile("loose watercolour with soft edges"), /Hand-inked/u, "the writer's own words stand alone");
assert.equal(profileStyleTextStillNeeded("", "danbooru"), false, "tag profiles keep instructions there (#7357)");
assert.equal(profileStyleTextStillNeeded("", "off"), false);
console.log("lost style text regression passed");
