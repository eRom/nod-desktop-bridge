import AppKit
import Foundation

// nod-pasteboard: saves, restores and writes the general pasteboard.
// Subcommands: save <dir> | restore <dir> | write-text (UTF-8 on stdin) | clear.
// Non-zero exit code and a message on stderr on failure.

struct SavedItem: Codable {
    var types: [String]
    var files: [String]
}

func fail(_ message: String) -> Never {
    FileHandle.standardError.write(Data((message + "\n").utf8))
    exit(1)
}

/** Safe file name for a type identifier (the "/" of MIME types are replaced). */
func fileName(index: Int, type: String) -> String {
    let safe = type.replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: ":", with: "_")
    return "\(index)-\(safe).bin"
}

func save(to dir: String) {
    let root = URL(fileURLWithPath: dir, isDirectory: true)
    var saved: [SavedItem] = []
    let items = NSPasteboard.general.pasteboardItems ?? []
    for (index, item) in items.enumerated() {
        var entry = SavedItem(types: [], files: [])
        for type in item.types {
            // Dynamic "dyn.*" types are derived by the system: they rebuild themselves.
            if type.rawValue.hasPrefix("dyn.") { continue }
            guard let data = item.data(forType: type) else { continue }
            let name = fileName(index: index, type: type.rawValue)
            do {
                try data.write(to: root.appendingPathComponent(name))
            } catch {
                fail("cannot write \(name): \(error.localizedDescription)")
            }
            entry.types.append(type.rawValue)
            entry.files.append(name)
        }
        saved.append(entry)
    }
    do {
        let json = try JSONEncoder().encode(saved)
        try json.write(to: root.appendingPathComponent("items.json"))
    } catch {
        fail("cannot write items.json: \(error.localizedDescription)")
    }
}

func restore(from dir: String) {
    let root = URL(fileURLWithPath: dir, isDirectory: true)
    let saved: [SavedItem]
    do {
        let json = try Data(contentsOf: root.appendingPathComponent("items.json"))
        saved = try JSONDecoder().decode([SavedItem].self, from: json)
    } catch {
        fail("cannot read items.json: \(error.localizedDescription)")
    }
    // Writing a file URL is asynchronous and the pasteboard server sometimes drops it without an error
    // (empty pasteboard after the process exits, seen on 2026-11-27, about 1 time in 10). So the bytes are read back
    // after a short pause, and rewritten as long as the read-back differs.
    for _ in 0..<5 {
        writeItems(saved, root: root)
        Thread.sleep(forTimeInterval: 0.15)
        if isRestored(saved, root: root) { return }
    }
    fail("pasteboard content differs after restore")
}

func writeItems(_ saved: [SavedItem], root: URL) {
    var items: [NSPasteboardItem] = []
    for entry in saved {
        let item = NSPasteboardItem()
        for (type, name) in zip(entry.types, entry.files) {
            guard let data = try? Data(contentsOf: root.appendingPathComponent(name)) else {
                fail("cannot read \(name)")
            }
            if !item.setData(data, forType: NSPasteboard.PasteboardType(type)) {
                fail("cannot set type \(type)")
            }
        }
        items.append(item)
    }
    let pasteboard = NSPasteboard.general
    pasteboard.clearContents()
    if !items.isEmpty && !pasteboard.writeObjects(items) {
        fail("cannot write pasteboard items")
    }
}

/** Compares the current pasteboard to the saved bytes, type by type. */
func isRestored(_ saved: [SavedItem], root: URL) -> Bool {
    let current = NSPasteboard.general.pasteboardItems ?? []
    if current.count != saved.count { return false }
    for (item, entry) in zip(current, saved) {
        for (type, name) in zip(entry.types, entry.files) {
            let expected = try? Data(contentsOf: root.appendingPathComponent(name))
            if item.data(forType: NSPasteboard.PasteboardType(type)) != expected { return false }
        }
    }
    return true
}

func writeText() {
    let data = FileHandle.standardInput.readDataToEndOfFile()
    guard let text = String(data: data, encoding: .utf8) else { fail("stdin is not valid UTF-8") }
    let pasteboard = NSPasteboard.general
    pasteboard.clearContents()
    if !pasteboard.setString(text, forType: .string) { fail("cannot write text") }
    _ = pasteboard.types
}

let args = CommandLine.arguments
guard args.count >= 2 else { fail("usage: nod-pasteboard save <dir> | restore <dir> | write-text | clear") }

switch args[1] {
case "save":
    guard args.count == 3 else { fail("usage: nod-pasteboard save <dir>") }
    save(to: args[2])
case "restore":
    guard args.count == 3 else { fail("usage: nod-pasteboard restore <dir>") }
    restore(from: args[2])
case "write-text":
    writeText()
case "clear":
    NSPasteboard.general.clearContents()
default:
    fail("unknown command: \(args[1])")
}
