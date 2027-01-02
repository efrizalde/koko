// Koko in the system open-with and share choices (#1675). Android gets
// SEND and VIEW intent filters on the main activity for the supported
// types; iOS gets the same set as document types, so Files and other
// apps offer Koko and the file lands in the app inbox. The lists mirror
// RECEIVED_MIME_TYPES and RECEIVED_UTIS in src/state/receivedFileModel.ts;
// the unit test holds the two in step.
const MIME_TYPES = [
  "image/*",
  "text/*",
  "application/pdf",
  "application/json",
  "application/xml",
  "application/zip",
  "application/x-tar",
  "application/gzip",
  "application/x-7z-compressed",
  "application/vnd.rar",
  "application/msword",
  "application/vnd.ms-excel",
  "application/vnd.ms-powerpoint",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  "application/vnd.oasis.opendocument.text",
  "application/vnd.oasis.opendocument.spreadsheet",
  "application/vnd.oasis.opendocument.presentation",
];

const UTIS = [
  "public.image",
  "public.text",
  "public.source-code",
  "public.json",
  "public.xml",
  "public.comma-separated-values-text",
  "com.adobe.pdf",
  "public.archive",
  "public.zip-archive",
  "public.tar-archive",
  "public.gnu-zip-archive",
  "org.openxmlformats.wordprocessingml.document",
  "org.openxmlformats.spreadsheetml.sheet",
  "org.openxmlformats.presentationml.presentation",
  "com.microsoft.word.doc",
  "com.microsoft.excel.xls",
  "com.microsoft.powerpoint.ppt",
  "org.oasis-open.opendocument.text",
  "org.oasis-open.opendocument.spreadsheet",
  "org.oasis-open.opendocument.presentation",
];

// Marks the filters this plugin owns, so a repeated prebuild replaces
// them instead of stacking copies.
const MARKER_CATEGORY = "dev.koko.mobile.RECEIVED_FILE";

function intentFilters() {
  const data = MIME_TYPES.map((mimeType) => ({ $: { "android:mimeType": mimeType } }));
  const filter = (action, entries) => ({
    action: [{ $: { "android:name": action } }],
    category: [
      { $: { "android:name": "android.intent.category.DEFAULT" } },
      { $: { "android:name": MARKER_CATEGORY } },
    ],
    data: entries,
  });
  return [
    filter("android.intent.action.SEND", data),
    filter("android.intent.action.VIEW", [
      { $: { "android:scheme": "content" } },
      { $: { "android:scheme": "file" } },
      ...data,
    ]),
  ];
}

function isOurs(filter) {
  return (filter.category ?? []).some(
    (category) => category.$?.["android:name"] === MARKER_CATEGORY,
  );
}

/** Add the received-file filters to the launcher activity, once. */
function applyAndroidManifest(manifest) {
  const application = manifest.manifest.application?.[0];
  if (!application) throw new Error("Android application manifest is missing");
  const activities = application.activity ?? [];
  const main =
    activities.find((activity) =>
      (activity["intent-filter"] ?? []).some((filter) =>
        (filter.action ?? []).some(
          (action) => action.$?.["android:name"] === "android.intent.action.MAIN",
        ),
      ),
    ) ?? activities[0];
  if (!main) throw new Error("Android main activity is missing");
  main["intent-filter"] = [
    ...(main["intent-filter"] ?? []).filter((filter) => !isOurs(filter)),
    ...intentFilters(),
  ];
  return manifest;
}

/** Declare the document types iOS offers Koko for. */
function applyInfoPlist(plist) {
  plist.CFBundleDocumentTypes = [
    {
      CFBundleTypeName: "Document",
      CFBundleTypeRole: "Viewer",
      LSHandlerRank: "Alternate",
      LSItemContentTypes: [...UTIS],
    },
  ];
  // The file is copied into the inbox, never edited in place, so
  // cancelling can delete the copy and leave the original untouched.
  plist.LSSupportsOpeningDocumentsInPlace = false;
  return plist;
}

function withReceivedFile(config) {
  // Required lazily so the pure builders above load in unit tests
  // without the Expo toolchain installed.
  const { withAndroidManifest, withInfoPlist } = require("expo/config-plugins");
  config = withAndroidManifest(config, (config) => {
    config.modResults = applyAndroidManifest(config.modResults);
    return config;
  });
  return withInfoPlist(config, (config) => {
    config.modResults = applyInfoPlist(config.modResults);
    return config;
  });
}

withReceivedFile.MIME_TYPES = MIME_TYPES;
withReceivedFile.UTIS = UTIS;
withReceivedFile.MARKER_CATEGORY = MARKER_CATEGORY;
withReceivedFile.applyAndroidManifest = applyAndroidManifest;
withReceivedFile.applyInfoPlist = applyInfoPlist;
module.exports = withReceivedFile;
