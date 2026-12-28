// An attachment's file name split for a narrow caption: the stem takes the
// ellipsis and a short trailing extension stays whole, so two same-prefix
// files of different kinds never read alike. Only a short extension splits
// off: dotfiles, trailing dots, dots in folder names, and long dotted
// suffixes keep truncating as one name.

export interface AttachmentNameParts {
  stem: string
  extension: string
}

export function splitAttachmentName(name: string): AttachmentNameParts {
  const separator = Math.max(name.lastIndexOf('/'), name.lastIndexOf('\\'))
  const dot = name.lastIndexOf('.')
  // The dot must sit inside the last path segment, with a stem before it:
  // a dotfile's leading dot names the file, it does not start an extension.
  if (dot <= separator + 1) return { stem: name, extension: '' }
  const extension = name.slice(dot)
  if (extension.length > 11 || !/^\.[A-Za-z0-9]+$/.test(extension)) return { stem: name, extension: '' }
  return { stem: name.slice(0, dot), extension }
}
