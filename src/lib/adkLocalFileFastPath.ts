/**
 * Detects whether a user message with attached `local-file://` references is a
 * straightforward request to load/display those files in the browser map/table
 * rather than an analytical SQL/styling/search query requiring LLM turns.
 */
export function isSimpleLocalFileLoadPrompt(rawMessage: string): {
  isPureLoad: boolean;
  fileLines: string[];
} {
  const attachedMatch = rawMessage.match(
    /\[ATTACHED_LOCAL_FILES\]([\s\S]*?)\[\/ATTACHED_LOCAL_FILES\]/i,
  );
  if (!attachedMatch || !attachedMatch[1]) {
    return { isPureLoad: false, fileLines: [] };
  }

  const fileLines = attachedMatch[1]
    .split("\n")
    .map((l) => l.replace(/^[-*•\s]+/, "").trim())
    .filter((l) => l.length > 0);

  const supportedFileLines = fileLines.filter((filePath) => {
    const lower = filePath.toLowerCase();
    return (
      lower.startsWith("local-file://") &&
      (lower.endsWith(".geojson") ||
        lower.endsWith(".json") ||
        lower.endsWith(".kml") ||
        lower.endsWith(".topojson") ||
        lower.endsWith(".parquet") ||
        lower.endsWith(".csv"))
    );
  });

  if (fileLines.length === 0 || supportedFileLines.length !== fileLines.length) {
    return { isPureLoad: false, fileLines };
  }

  const strippedPrompt = rawMessage
    .replace(/\[ACTIVE_MAP_LAYERS\][\s\S]*?\[\/ACTIVE_MAP_LAYERS\]/gi, "")
    .replace(/\[ATTACHED_BOUNDARY_CONTEXT\][\s\S]*?\[\/ATTACHED_BOUNDARY_CONTEXT\]/gi, "")
    .replace(/\[ATTACHED_LOCAL_FILES\][\s\S]*?\[\/ATTACHED_LOCAL_FILES\]/gi, "")
    .replace(/\[MAP_SQL_CONTEXT\][\s\S]*?\[\/MAP_SQL_CONTEXT\]/gi, "")
    .replace(/\[PERMISSION_RESPONSE:[^\]]+\]/gi, "")
    .trim();

  if (!strippedPrompt) {
    return { isPureLoad: true, fileLines };
  }

  if (/https?:\/\//i.test(strippedPrompt)) {
    return { isPureLoad: false, fileLines };
  }

  const hasAnalyticalOrSpecialIntent =
    /\b(sql|select|from|where|count|sum|avg|average|min|max|top|bottom|sort|order|group|join|filter|limit|describe|schema|column|columns|row|rows|table|query|analy[sz]e|analysis|stat|stats|summary|summarize|explain|insights|chart|histogram|calculate|compute|unique|distinct|duplicate|distribution|breakdown|compare|report|extract|convert|export|buffer|clip|split|merge|intersect|style|colou?r|palette|gradient|category|pincode|zip|zipcode|locus|score|search|find|nearest|nearby|route|directions|distance|measure|area|perimeter|length|how\s+many|tell\s+me|what\s+is|which|list|kitn[aei]|kya|kaun|kaise|nikalo)\b|[><=?;]/i.test(
      strippedPrompt,
    );

  if (hasAnalyticalOrSpecialIntent) {
    return { isPureLoad: false, fileLines };
  }

  const hasLoadIntentVerb =
    /\b(load|show|open|display|add|plot|render|view|upload|import|dikhao|dikhana|lagao|laga|karo|kardo|krdo|daal|daalo)\b/i.test(
      strippedPrompt,
    );

  return { isPureLoad: hasLoadIntentVerb, fileLines };
}
