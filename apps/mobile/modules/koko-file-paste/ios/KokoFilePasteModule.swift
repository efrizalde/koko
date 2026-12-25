import ExpoModulesCore
import UIKit
import UniformTypeIdentifiers

// A file copied in another app pastes into the composer as an attachment.
// React Native's text input has no paste event, and a file paste inserts
// no text, so nothing reaches JavaScript on its own. This module watches
// the one paste the user makes in the focused composer: text pastes and
// image pastes keep the system behavior, a file paste is copied to the
// caches folder and handed to JavaScript, which attaches it through the
// same path as the file picker and deletes the temporary copy.
public class KokoFilePasteModule: Module {
  public func definition() -> ModuleDefinition {
    Name("KokoFilePaste")

    Events("onFilePaste")

    Function("setComposerFocused") { (focused: Bool) in
      KokoFilePaste.composerFocused = focused
      if focused {
        KokoFilePaste.install()
      }
    }

    OnCreate {
      KokoFilePaste.module = self
      KokoFilePaste.install()
    }

    OnDestroy {
      if KokoFilePaste.module === self {
        KokoFilePaste.module = nil
        KokoFilePaste.composerFocused = false
      }
    }
  }
}

enum KokoFilePaste {
  static weak var module: KokoFilePasteModule?
  static var composerFocused = false
  private static var installed = false

  static func install() {
    guard !installed else { return }
    installed = true
    swizzle(UITextView.self, #selector(UITextView.paste(_:)), #selector(UITextView.koko_paste(_:)))
    swizzle(
      UITextView.self,
      #selector(UIResponder.canPerformAction(_:withSender:)),
      #selector(UITextView.koko_canPerformAction(_:withSender:))
    )
  }

  private static func swizzle(_ cls: AnyClass, _ original: Selector, _ replacement: Selector) {
    guard let originalMethod = class_getInstanceMethod(cls, original),
          let replacementMethod = class_getInstanceMethod(cls, replacement)
    else { return }
    // Add first so an inherited method is never exchanged on its superclass.
    if class_addMethod(
      cls,
      original,
      method_getImplementation(replacementMethod),
      method_getTypeEncoding(replacementMethod)
    ) {
      class_replaceMethod(
        cls,
        replacement,
        method_getImplementation(originalMethod),
        method_getTypeEncoding(originalMethod)
      )
    } else {
      method_exchangeImplementations(originalMethod, replacementMethod)
    }
  }

  /// One pasteboard item that carries a file: the type to load it by, or
  /// nil when only its file URL is on offer.
  struct Candidate {
    let provider: NSItemProvider
    let typeIdentifier: String?
  }

  /// The file items on the pasteboard, from type metadata only. Reading
  /// this never prompts; the prompt belongs to the explicit paste, which
  /// is the only place the contents are read.
  static func candidates() -> [Candidate] {
    UIPasteboard.general.itemProviders.compactMap { provider in
      let types = provider.registeredTypeIdentifiers
      if let fileType = types.first(where: isFileType) {
        return Candidate(provider: provider, typeIdentifier: fileType)
      }
      if types.contains(UTType.fileURL.identifier) {
        return Candidate(provider: provider, typeIdentifier: nil)
      }
      return nil
    }
  }

  /// A type that is a document in its own right: a PDF, a voice memo, an
  /// archive. Text, rich text, links, and images keep their paste.
  private static func isFileType(_ identifier: String) -> Bool {
    guard let type = UTType(identifier), type.conforms(to: .data) else { return false }
    return !type.conforms(to: .text)
      && !type.conforms(to: .image)
      && !type.conforms(to: .url)
      && !type.conforms(to: .html)
  }

  /// True when this paste should attach files instead of running the
  /// system paste. When an app copies text together with a file version
  /// of it, the text wins. A lone string that is just the file's name
  /// does not count as text.
  static func shouldAttachFiles() -> Bool {
    let files = candidates()
    guard !files.isEmpty else { return false }
    let pasteboard = UIPasteboard.general
    guard pasteboard.hasStrings, let text = pasteboard.string?.trimmingCharacters(in: .whitespacesAndNewlines),
          !text.isEmpty
    else { return true }
    let names = Set(files.compactMap { $0.provider.suggestedName })
    return names.contains(text)
  }

  static func attachFiles() {
    let files = candidates()
    guard !files.isEmpty else { return }
    var attached: [[String: Any]] = []
    var failed = 0
    let group = DispatchGroup()
    let lock = NSLock()
    for candidate in files {
      group.enter()
      load(candidate) { result in
        lock.lock()
        if let result {
          attached.append(result)
        } else {
          failed += 1
        }
        lock.unlock()
        group.leave()
      }
    }
    group.notify(queue: .main) {
      var payload: [String: Any] = ["files": attached]
      if failed > 0 {
        payload["error"] = attached.isEmpty
          ? "That file could not be pasted. Try the attach button instead."
          : "Some files could not be pasted. Try the attach button for those."
      }
      module?.sendEvent("onFilePaste", payload)
    }
  }

  private static func load(_ candidate: Candidate, completion: @escaping ([String: Any]?) -> Void) {
    if let typeIdentifier = candidate.typeIdentifier {
      // The loaded file is temporary, so copy it inside the completion.
      candidate.provider.loadFileRepresentation(forTypeIdentifier: typeIdentifier) { url, _ in
        guard let url else {
          completion(nil)
          return
        }
        completion(copy(url, suggestedName: candidate.provider.suggestedName, typeIdentifier: typeIdentifier))
      }
    } else {
      candidate.provider.loadItem(forTypeIdentifier: UTType.fileURL.identifier, options: nil) { item, _ in
        guard let url = item as? URL else {
          completion(nil)
          return
        }
        let scoped = url.startAccessingSecurityScopedResource()
        defer {
          if scoped { url.stopAccessingSecurityScopedResource() }
        }
        completion(copy(url, suggestedName: candidate.provider.suggestedName, typeIdentifier: nil))
      }
    }
  }

  private static func copy(_ source: URL, suggestedName: String?, typeIdentifier: String?) -> [String: Any]? {
    let name = fileName(suggestedName: suggestedName, source: source, typeIdentifier: typeIdentifier)
    do {
      let folder = try FileManager.default.url(
        for: .cachesDirectory,
        in: .userDomainMask,
        appropriateFor: nil,
        create: true
      ).appendingPathComponent("koko-paste", isDirectory: true)
      try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
      let destination = folder.appendingPathComponent("\(UUID().uuidString)-\(name)")
      try FileManager.default.copyItem(at: source, to: destination)
      let size = (try? FileManager.default.attributesOfItem(atPath: destination.path)[.size] as? NSNumber)?.intValue
      var file: [String: Any] = ["uri": destination.absoluteString, "name": name]
      if let mimeType = typeIdentifier.flatMap({ UTType($0)?.preferredMIMEType }) {
        file["mimeType"] = mimeType
      }
      if let size {
        file["size"] = size
      }
      return file
    } catch {
      return nil
    }
  }

  private static func fileName(suggestedName: String?, source: URL, typeIdentifier: String?) -> String {
    var name = (suggestedName ?? source.lastPathComponent)
      .components(separatedBy: "/").last ?? ""
    if name.isEmpty {
      name = "Pasted file"
    }
    if (name as NSString).pathExtension.isEmpty,
       let ext = typeIdentifier.flatMap({ UTType($0)?.preferredFilenameExtension }) {
      name += ".\(ext)"
    }
    return name
  }
}

extension UITextView {
  @objc func koko_paste(_ sender: Any?) {
    guard KokoFilePaste.composerFocused, KokoFilePaste.shouldAttachFiles() else {
      // After the exchange this selector runs the system paste.
      koko_paste(sender)
      return
    }
    KokoFilePaste.attachFiles()
  }

  @objc func koko_canPerformAction(_ action: Selector, withSender sender: Any?) -> Bool {
    if action == #selector(UITextView.paste(_:)),
       KokoFilePaste.composerFocused,
       !UIPasteboard.general.hasStrings,
       !KokoFilePaste.candidates().isEmpty {
      return true
    }
    return koko_canPerformAction(action, withSender: sender)
  }
}
