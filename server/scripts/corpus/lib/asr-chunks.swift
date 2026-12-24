import Foundation
import Speech

struct ChunkInput: Codable {
    let id: String
    let wavPath: String
    let startMs: Int
    let endMs: Int
}

struct WordToken: Codable {
    let chunkId: String
    let text: String
    let startMs: Int
    let endMs: Int
}

struct ChunkOutput: Codable {
    let id: String
    let ok: Bool
    let error: String?
    let transcript: String
    let words: [WordToken]
}

let args = CommandLine.arguments
guard args.count >= 3 else {
    fputs("Usage: asr-chunks <manifest.json> <output.json>\n", stderr)
    exit(2)
}

let manifestData = try Data(contentsOf: URL(fileURLWithPath: args[1]))
let chunks = try JSONDecoder().decode([ChunkInput].self, from: manifestData)

guard let recognizer = SFSpeechRecognizer(locale: Locale(identifier: "en-US")), recognizer.isAvailable else {
    fputs("SFSpeechRecognizer en-US unavailable\n", stderr)
    exit(3)
}

var outputs: [ChunkOutput] = []

for chunk in chunks {
    var done = false
    var resultText = ""
    var resultError: String? = nil
    var tokens: [WordToken] = []

    let req = SFSpeechURLRecognitionRequest(url: URL(fileURLWithPath: chunk.wavPath))
    req.requiresOnDeviceRecognition = true
    req.shouldReportPartialResults = false
    if #available(macOS 13.0, *) {
        req.addsPunctuation = false
    }

    let task = recognizer.recognitionTask(with: req) { res, err in
        if let err = err {
            resultError = err.localizedDescription
            done = true
            return
        }
        if let res = res, res.isFinal {
            resultText = res.bestTranscription.formattedString
            for seg in res.bestTranscription.segments {
                let rawStart = chunk.startMs + Int((seg.timestamp * 1000.0).rounded())
                let rawEnd = chunk.startMs + Int(((seg.timestamp + seg.duration) * 1000.0).rounded())
                let parts = seg.substring.split(whereSeparator: { $0.isWhitespace }).map(String.init)
                if parts.isEmpty { continue }
                if parts.count == 1 {
                    tokens.append(WordToken(chunkId: chunk.id, text: parts[0], startMs: rawStart, endMs: max(rawStart + 1, rawEnd)))
                } else {
                    let totalLen = max(1, parts.reduce(0) { $0 + max(1, $1.count) })
                    var cursor = rawStart
                    let span = max(parts.count, rawEnd - rawStart)
                    var acc = 0
                    for (i, w) in parts.enumerated() {
                        acc += max(1, w.count)
                        let end = (i == parts.count - 1)
                            ? max(cursor + 1, rawEnd)
                            : max(cursor + 1, rawStart + Int((Double(span) * Double(acc) / Double(totalLen)).rounded()))
                        tokens.append(WordToken(chunkId: chunk.id, text: w, startMs: cursor, endMs: end))
                        cursor = end
                    }
                }
            }
            done = true
        }
    }

    let maxWait = max(15.0, Double(chunk.endMs - chunk.startMs) / 1000.0 * 1.5 + 10.0)
    let deadline = Date().addingTimeInterval(maxWait)
    while !done && Date() < deadline {
        RunLoop.main.run(until: Date().addingTimeInterval(0.05))
    }
    if !done {
        task.cancel()
        resultError = "timeout after \(Int(maxWait))s"
    }

    outputs.append(ChunkOutput(
        id: chunk.id,
        ok: resultError == nil,
        error: resultError,
        transcript: resultText,
        words: tokens
    ))
    let status = resultError == nil ? "ok(\(tokens.count)w)" : "ERR(\(resultError!))"
    fputs("[asr] \(chunk.id) \(chunk.startMs)-\(chunk.endMs)ms -> \(status)\n", stderr)
}

let encoder = JSONEncoder()
encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
let outData = try encoder.encode(outputs)
try outData.write(to: URL(fileURLWithPath: args[2]))
