import Foundation
import Observation
import Security
import SwiftUI
import QuickLook
import UniformTypeIdentifiers
import WebKit
import CoreImage.CIFilterBuiltins

enum QuickshareConfig {
    static let origin = URL(string: "https://filesharen.app")!
    static let group = "group.com.andrewbaughman.Quickshare"
    static let keychainGroup = Bundle.main.object(forInfoDictionaryKey: "QuickshareKeychainAccessGroup") as? String ?? ""
    static let limit: Int64 = 25 * 1024 * 1024
}

struct StagedFile: Codable, Identifiable, Hashable {
    let id: UUID
    let name: String
    let size: Int64
    var url: URL { SharedStore.directory.appendingPathComponent(id.uuidString).appendingPathComponent("file") }
}

struct UploadResult: Codable, Identifiable, Hashable {
    let id: UUID
    let name: String
    let url: URL
    let deleteUrl: URL
    let expiresAt: Date
    // A distinct key excludes sizes previously inferred from the staged file.
    var serverSize: Int64? = nil

    func fetchSize() async -> Int64? {
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData)
        request.httpMethod = "HEAD"
        request.setValue("identity", forHTTPHeaderField: "Accept-Encoding")
        guard let (_, response) = try? await URLSession.shared.data(for: request),
              let http = response as? HTTPURLResponse, http.statusCode == 200,
              let length = http.value(forHTTPHeaderField: "Content-Length"),
              let bytes = Int64(length), bytes > 0 else { return nil }
        return bytes
    }
}

enum SharedStore {
    static var directory: URL {
        guard let group = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: QuickshareConfig.group) else {
            // A missing entitlement is surfaced by stage(), not silently stored in a private container.
            return URL(fileURLWithPath: "/nonexistent-quickshare-container")
        }
        return group.appendingPathComponent("Uploads", isDirectory: true)
    }

    static func stage(_ source: URL, name: String) throws -> StagedFile {
        guard FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: QuickshareConfig.group) != nil else {
            throw Failure.message("Shared storage is unavailable. Check the App Group signing configuration.")
        }
        let sourceSize = try source.resourceValues(forKeys: [.fileSizeKey]).fileSize
        if let sourceSize, sourceSize == 0 || Int64(sourceSize) > QuickshareConfig.limit {
            throw Failure.message("Choose a non-empty file no larger than 25 MiB.")
        }
        let id = UUID()
        let folder = directory.appendingPathComponent(id.uuidString, isDirectory: true)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true,
                                                attributes: [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication])
        do {
            let destination = folder.appendingPathComponent("file")
            try FileManager.default.copyItem(at: source, to: destination)
            let attributes = try FileManager.default.attributesOfItem(atPath: destination.path)
            let size = (attributes[.size] as? NSNumber)?.int64Value ?? 0
            guard size > 0, size <= QuickshareConfig.limit else {
                throw Failure.message("Choose a non-empty file no larger than 25 MiB.")
            }
            let item = StagedFile(id: id, name: name, size: size)
            try JSONEncoder().encode(item).write(to: folder.appendingPathComponent("metadata.json"), options: .atomic)
            var resource = URLResourceValues()
            resource.isExcludedFromBackup = true
            var mutableFolder = folder
            try mutableFolder.setResourceValues(resource)
            return item
        } catch {
            try? FileManager.default.removeItem(at: folder)
            throw error
        }
    }

    static func pending() -> [StagedFile] {
        let folders = (try? FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: [.creationDateKey])) ?? []
        return folders.compactMap {
            if let created = try? $0.resourceValues(forKeys: [.creationDateKey]).creationDate,
               created < Date().addingTimeInterval(-7 * 24 * 60 * 60) {
                try? FileManager.default.removeItem(at: $0)
                return nil
            }
            guard let data = try? Data(contentsOf: $0.appendingPathComponent("metadata.json")),
                  let file = try? JSONDecoder().decode(StagedFile.self, from: data),
                  FileManager.default.fileExists(atPath: file.url.path) else { return nil }
            return file
        }
    }

    static func remove(_ file: StagedFile) throws {
        try FileManager.default.removeItem(at: directory.appendingPathComponent(file.id.uuidString))
    }

    static func save(_ result: UploadResult) throws {
        let data = try JSONEncoder().encode(result)
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: "Quickshare.Uploads",
            kSecAttrAccount as String: result.id.uuidString,
            kSecAttrAccessGroup as String: QuickshareConfig.keychainGroup,
            kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
            kSecValueData as String: data
        ]
        let status = SecItemAdd(query as CFDictionary, nil)
        guard status == errSecSuccess else {
            throw Failure.message("The links could not be saved securely (Keychain error \(status)). Copy both links before closing.")
        }
    }

    static func results() -> [UploadResult] {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: "Quickshare.Uploads",
            kSecAttrAccessGroup as String: QuickshareConfig.keychainGroup,
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitAll
        ]
        var value: CFTypeRef?
        guard SecItemCopyMatching(query as CFDictionary, &value) == errSecSuccess else { return [] }
        return ((value as? [Data]) ?? []).compactMap { try? JSONDecoder().decode(UploadResult.self, from: $0) }
            .sorted { $0.expiresAt > $1.expiresAt }
    }

    private static func resultQuery(_ result: UploadResult) -> [String: Any] {
        [kSecClass as String: kSecClassGenericPassword,
                                    kSecAttrService as String: "Quickshare.Uploads",
                                    kSecAttrAccount as String: result.id.uuidString,
                                    kSecAttrAccessGroup as String: QuickshareConfig.keychainGroup]
    }

    static func cacheServerSize(_ result: UploadResult) {
        guard let data = try? JSONEncoder().encode(result) else { return }
        // Update only, so a late metadata response cannot recreate a deleted link.
        SecItemUpdate(resultQuery(result) as CFDictionary, [kSecValueData as String: data] as CFDictionary)
    }

    static func remove(_ result: UploadResult) throws {
        let status = SecItemDelete(resultQuery(result) as CFDictionary)
        guard status == errSecSuccess || status == errSecItemNotFound else {
            throw Failure.message("Storage was cleared, but history could not be updated. Retry deletion.")
        }
    }
}

enum FileDeletion {
    private struct Receipt: Decodable {
        let storage: String
    }

    static func delete(_ result: UploadResult) async throws {
        let parts = (result.deleteUrl.fragment ?? "").split(separator: ".", omittingEmptySubsequences: false)
        let allowed = CharacterSet(charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-")
        guard parts.count == 2, parts[0].count == 22, parts[1].count == 43,
              parts.allSatisfy({ !$0.unicodeScalars.contains(where: { !allowed.contains($0) }) }) else {
            throw Failure.message("The deletion link is invalid.")
        }
        var request = URLRequest(url: QuickshareConfig.origin.appendingPathComponent("api/files/\(parts[0])/delete"))
        request.httpMethod = "POST"
        request.setValue(QuickshareConfig.origin.absoluteString, forHTTPHeaderField: "Origin")
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONSerialization.data(withJSONObject: ["token": String(parts[1])])
        request.setValue("1", forHTTPHeaderField: "X-Confirm-Storage")
        let (data, response) = try await URLSession.shared.data(for: request)
        guard let http = response as? HTTPURLResponse else {
            throw Failure.message("The service returned an invalid deletion response.")
        }
        switch http.statusCode {
        case 200:
            guard (try? JSONDecoder().decode(Receipt.self, from: data))?.storage == "removed" else {
                throw Failure.message("The server accepted deletion but did not confirm storage removal. The history entry was kept.")
            }
        case 202:
            throw Failure.message("The link is disabled. Storage cleanup is still pending. Retry later to clear history.")
        case 403:
            throw Failure.message("The server rejected the deletion link. It may be invalid or the file may already be gone.")
        default:
            throw Failure.message("The service could not complete deletion (HTTP \(http.statusCode)). Retry later.")
        }
        try SharedStore.remove(result)
    }
}

enum Failure: LocalizedError {
    case message(String)
    var errorDescription: String? { if case .message(let message) = self { return message }; return nil }
}

private struct ServerResult: Decodable {
    let url: URL
    let deleteUrl: URL
    let expiresAt: String
}

@MainActor @Observable final class UploadModel {
    var file: StagedFile
    var result: UploadResult?
    var error: String?
    private var verificationToken: String?
    private(set) var verifiedAt: Date?
    private(set) var verificationID = UUID()
    var isUploading = false
    var progress: Double = 0
    private var task: Task<Void, Never>?

    init(file: StagedFile) { self.file = file }

    func verified(_ token: String, for id: UUID) {
        guard id == verificationID, !isUploading, result == nil, verifiedAt == nil else { return }
        verificationToken = token
        verifiedAt = Date()
    }

    func restartVerification() {
        verificationID = UUID()
        verificationToken = nil
        verifiedAt = nil
    }

    func upload() {
        guard !isUploading, result == nil else { return }
        // Allow a minute for the upload before the five-minute token expires.
        guard let token = verificationToken, let verifiedAt,
              (0..<240).contains(Date().timeIntervalSince(verifiedAt)) else {
            restartVerification()
            return
        }
        isUploading = true
        restartVerification()
        progress = 0
        error = nil
        task = Task {
            do {
                var request = URLRequest(url: QuickshareConfig.origin.appendingPathComponent("api/ios/uploads"))
                request.httpMethod = "POST"
                request.setValue("application/octet-stream", forHTTPHeaderField: "Content-Type")
                request.setValue(QuickshareConfig.origin.absoluteString, forHTTPHeaderField: "Origin")
                request.setValue(token, forHTTPHeaderField: "X-Turnstile-Token")
                let allowed = CharacterSet(charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_.!~*'()")
                request.setValue(file.name.addingPercentEncoding(withAllowedCharacters: allowed), forHTTPHeaderField: "X-File-Name")
                let delegate = UploadProgress { [self] fraction in
                    Task { @MainActor in self.progress = fraction }
                }
                let (data, response) = try await URLSession.shared.upload(for: request, fromFile: file.url, delegate: delegate)
                guard let http = response as? HTTPURLResponse else { throw Failure.message("Invalid response from the service.") }
                guard http.statusCode == 201 else {
                    let message = (try? JSONSerialization.jsonObject(with: data) as? [String: String])?["error"]
                    throw Failure.message(message ?? "Upload failed (\(http.statusCode)).")
                }
                let decoded = try JSONDecoder().decode(ServerResult.self, from: data)
                let formatter = ISO8601DateFormatter()
                formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
                guard let date = formatter.date(from: decoded.expiresAt) ?? ISO8601DateFormatter().date(from: decoded.expiresAt),
                      decoded.url.scheme == "https", decoded.deleteUrl.scheme == "https",
                      decoded.deleteUrl.host == QuickshareConfig.origin.host, decoded.deleteUrl.fragment != nil else {
                    throw Failure.message("The service returned invalid links. The upload may have succeeded.")
                }
                let result = UploadResult(id: file.id, name: file.name, url: decoded.url, deleteUrl: decoded.deleteUrl, expiresAt: date)
                self.result = result
                do {
                    try SharedStore.save(result)
                    try SharedStore.remove(file)
                } catch { self.error = error.localizedDescription }
            } catch is CancellationError {
                error = "Upload cancelled. If the server already saved the file, it will expire automatically."
            } catch {
                self.error = "\(error.localizedDescription) The server may have saved the file; retrying could create another link."
            }
            isUploading = false
        }
    }

    func cancel() { task?.cancel() }
}

private final class UploadProgress: NSObject, URLSessionTaskDelegate, @unchecked Sendable {
    let update: @Sendable (Double) -> Void
    init(update: @escaping @Sendable (Double) -> Void) { self.update = update }
    func urlSession(_ session: URLSession, task: URLSessionTask, didSendBodyData bytesSent: Int64,
                    totalBytesSent: Int64, totalBytesExpectedToSend: Int64) {
        guard totalBytesExpectedToSend > 0 else { return }
        update(Double(totalBytesSent) / Double(totalBytesExpectedToSend))
    }
}

struct UploadView: View {
    @State private var model: UploadModel
    @State private var activity: FileActivity?
    @State private var showSuccess = false
    @State private var retryAttempt: UUID?
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    var done: (() -> Void)?

    init(file: StagedFile, done: (() -> Void)? = nil) {
        _model = State(initialValue: UploadModel(file: file))
        self.done = done
    }

    private var needsVerification: Bool {
        model.result == nil && !model.isUploading && model.verifiedAt == nil
    }

    private var displayedActivity: FileActivity? {
        if needsVerification && retryAttempt != model.verificationID { return .verifying }
        return activity
    }

    var body: some View {
        NavigationStack {
            Form {
                if let result = model.result {
                    ResultSections(result: result, stagedSize: model.file.size, activity: $activity, onDeleted: done)
                } else {
                    Section("File") {
                        Text(model.file.name)
                        Text(ByteCountFormatter.string(fromByteCount: model.file.size, countStyle: .file))
                            .foregroundStyle(.secondary)
                    }
                    Section {
                        Text("Files can be up to 25 MiB. Anyone with the public link can open or download this file for 7 days.")
                            .fixedSize(horizontal: false, vertical: true)
                        if model.isUploading {
                            ProgressView(value: model.progress) { Text("Uploading…") }
                            Button("Cancel upload", role: .cancel) { model.cancel() }
                        } else {
                            if retryAttempt == model.verificationID && model.verifiedAt == nil {
                                Text("Verification couldn’t finish. Check your connection and try again.")
                                Button("Retry verification") { model.restartVerification() }
                            }
                            Button("Upload File") { model.upload() }
                                .disabled(model.verifiedAt == nil)
                        }
                    }
                }
                if let error = model.error {
                    Section { Text(error).foregroundStyle(.red) }
                }
            }
            .background {
                if needsVerification {
                    let attempt = model.verificationID
                    VerificationWebView { token in
                        guard model.verificationID == attempt else { return }
                        if let token {
                            model.verified(token, for: attempt)
                        } else {
                            retryAttempt = attempt
                        }
                    }
                    .id(attempt)
                    .accessibilityHidden(true)
                    .allowsHitTesting(false)
                    .task(id: attempt) {
                        do {
                            try await Task.sleep(for: .seconds(12))
                            retryAttempt = attempt
                        } catch { return }
                    }
                }
            }
            .task(id: model.verifiedAt) {
                guard let verifiedAt = model.verifiedAt else { return }
                let remaining = max(0, 240 + verifiedAt.timeIntervalSinceNow)
                do { try await Task.sleep(for: .seconds(remaining)) }
                catch { return }
                if model.verifiedAt == verifiedAt { model.restartVerification() }
            }
            .navigationTitle(model.result == nil ? "Share file" : "File ready")
            .toolbar { if let done { ToolbarItem(placement: .confirmationAction) { Button("Done", action: done) } } }
            .sensoryFeedback(.success, trigger: model.result?.id) { previous, current in
                previous == nil && current != nil
            }
        }
        .overlay(alignment: .top) {
            if showSuccess && activity == nil {
                UploadSuccessBanner()
                    .transition(reduceMotion ? .opacity : .move(edge: .top).combined(with: .opacity))
            }
        }
        .onChange(of: model.result?.id) { _, id in
            guard id != nil else { return }
            withAnimation(reduceMotion ? .easeIn : .spring(duration: 0.45)) { showSuccess = true }
        }
        .task(id: showSuccess) {
            guard showSuccess else { return }
            do {
                try await Task.sleep(for: .seconds(2))
                withAnimation(.easeOut(duration: 0.3)) { showSuccess = false }
            } catch { return }
        }
        .modifier(FileActivityOverlay(activity: displayedActivity))
    }
}

struct UploadSuccessBanner: View {
    var body: some View {
        Label {
            Text("Upload successful")
                .foregroundStyle(.white)
                .font(.subheadline.weight(.semibold))
        } icon: {
            Image(systemName: "checkmark.circle.fill")
                .foregroundStyle(.green)
        }
        .padding(.horizontal, 20)
        .padding(.vertical, 12)
        .background(.black, in: Capsule())
        .shadow(color: .black.opacity(0.2), radius: 8, y: 4)
        .padding(.horizontal)
        .padding(.top, 8)
        .allowsHitTesting(false)
    }
}

enum FileActivity {
    case deleting, loadingPreview, verifying

    var title: LocalizedStringKey {
        switch self {
        case .deleting: "Deleting…"
        case .loadingPreview: "Loading preview…"
        case .verifying: "Verifying…"
        }
    }
}

struct FileActivityOverlay: ViewModifier {
    let activity: FileActivity?

    func body(content: Content) -> some View {
        content
            .disabled(activity != nil)
            .accessibilityHidden(activity != nil)
            .interactiveDismissDisabled(activity != nil)
            .overlay {
                if let activity {
                    ZStack {
                        Color.black.opacity(0.2).ignoresSafeArea()
                        ProgressView(activity.title)
                            .controlSize(.large)
                            .padding(24)
                            .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 20))
                    }
                }
            }
    }
}

enum FileIcon {
    static func symbol(for name: String) -> String {
        guard let type = UTType(filenameExtension: (name as NSString).pathExtension) else { return "doc" }
        if type.conforms(to: .image) { return "photo" }
        if type.conforms(to: .movie) { return "film" }
        if type.conforms(to: .audio) { return "waveform" }
        if type.conforms(to: .archive) { return "archivebox" }
        if type.conforms(to: .pdf) { return "doc.richtext" }
        if type.conforms(to: .text) { return "doc.text" }
        return "doc"
    }
}

private struct FileHeader: View {
    let result: UploadResult
    let stagedSize: Int64?

    var body: some View {
        VStack(spacing: 8) {
            Image(systemName: FileIcon.symbol(for: result.name))
                .font(.largeTitle)
                .imageScale(.large)
                .foregroundStyle(.tint)
                .accessibilityHidden(true)
                .padding(.vertical, 6)
            Text(result.name)
                .font(.title2.weight(.semibold))
                .fixedSize(horizontal: false, vertical: true)
            if let size = result.serverSize ?? stagedSize {
                Text(size, format: .byteCount(style: .file))
                    .foregroundStyle(.secondary)
            }
            TimelineView(.periodic(from: .now, by: 60)) { context in
                let relative = RelativeDateTimeFormatter().localizedString(for: result.expiresAt, relativeTo: context.date)
                Text("Expires \(relative)")
                    .font(.subheadline)
                    .foregroundStyle(result.expiresAt.timeIntervalSince(context.date) < 86400 ? Color.orange : Color.secondary)
            }
        }
        .multilineTextAlignment(.center)
        .frame(maxWidth: .infinity)
    }
}

struct ResultSections: View {
    let result: UploadResult
    var stagedSize: Int64? = nil
    @Binding var activity: FileActivity?
    var onDeleted: (() -> Void)? = nil
    @State private var managementExpanded = false
    @State private var showQR = false
    @State private var confirmDelete = false
    @State private var previewURL: URL?
    @State private var error: String?

    var body: some View {
        Section {
            VStack(spacing: 20) {
                FileHeader(result: result, stagedSize: stagedSize)
                CopyLinkButton(url: result.url, isPrivate: false)
                    .labelStyle(.titleAndIcon)
                    .buttonStyle(.borderedProminent)
                    .controlSize(.regular)
            }
            .listRowBackground(Color.clear)
            .listRowInsets(EdgeInsets())
        }
        Section {
            ShareLink("Share Link", item: result.url)
            Button("Show QR Code", systemImage: "qrcode") { showQR = true }
                .sheet(isPresented: $showQR) {
                    QRCodeView(url: result.url)
                }
            Button {
                Task { await loadPreview() }
            } label: {
                Label("Preview File", systemImage: "doc.text.magnifyingglass")
            }
            .quickLookPreview($previewURL)
            .onChange(of: previewURL) { oldURL, newURL in
                if newURL == nil, let oldURL {
                    try? FileManager.default.removeItem(at: oldURL.deletingLastPathComponent())
                }
            }
        }
        Section("Management") {
            DisclosureGroup(isExpanded: $managementExpanded) {
                EmptyView()
            } label: {
                Label("Deletion Link", systemImage: "key")
            }
            if managementExpanded {
                Text("Anyone with this link can permanently delete your file. Keep it private.")
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
                CopyLinkButton(url: result.deleteUrl, isPrivate: true)
                ShareLink("Share Deletion Link", item: result.deleteUrl)
            }
        }
        Section {
            Button(role: .destructive) {
                confirmDelete = true
            } label: {
                Text("Delete File")
                    .frame(maxWidth: .infinity)
            }
                .confirmationDialog("Delete this file?", isPresented: $confirmDelete, titleVisibility: .visible) {
                    Button("Delete File", role: .destructive) { Task { await deleteFile() } }
                } message: {
                    Text("This removes \(result.name) from storage and history. The link will stop working.")
                }
                .alert("Unable to complete action", isPresented: Binding(
                    get: { error != nil }, set: { if !$0 { error = nil } }
                )) {
                    Button("OK") { error = nil }
                } message: { Text(error ?? "") }
        }
    }

    private func loadPreview() async {
        guard activity == nil else { return }
        activity = .loadingPreview
        defer { activity = nil }
        do {
            let (temporaryURL, response) = try await URLSession.shared.download(from: result.url)
            guard let response = response as? HTTPURLResponse, (200..<300).contains(response.statusCode) else {
                throw Failure.message("The file is unavailable or the link has expired.")
            }
            let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
            let name = (result.name as NSString).lastPathComponent
            let destination = directory.appendingPathComponent(name.isEmpty ? "file" : name)
            try FileManager.default.moveItem(at: temporaryURL, to: destination)
            previewURL = destination
        } catch {
            self.error = error.localizedDescription
        }
    }

    private func deleteFile() async {
        guard activity == nil else { return }
        activity = .deleting
        defer { activity = nil }
        do {
            try await FileDeletion.delete(result)
            onDeleted?()
        } catch {
            self.error = error.localizedDescription
        }
    }
}

private struct CopyLinkButton: View {
    let url: URL
    let isPrivate: Bool
    @State private var copyID: UUID?

    var body: some View {
        Button {
            if isPrivate {
                UIPasteboard.general.setItems([[UTType.utf8PlainText.identifier: url.absoluteString]],
                    options: [.localOnly: true, .expirationDate: Date().addingTimeInterval(300)])
            } else {
                UIPasteboard.general.url = url
            }
            copyID = UUID()
        } label: {
            Group {
                if copyID != nil {
                    Label("Copied", systemImage: "checkmark")
                } else if isPrivate {
                    Label("Copy Deletion Link", systemImage: "doc.on.doc")
                } else {
                    Label("Copy Link", systemImage: "doc.on.doc")
                }
            }
            .frame(maxWidth: .infinity, minHeight: isPrivate ? nil : 44, alignment: isPrivate ? .leading : .center)
        }
        .sensoryFeedback(.success, trigger: copyID) { _, current in current != nil }
        .task(id: copyID) {
            guard copyID != nil else { return }
            do {
                try await Task.sleep(for: .seconds(2))
                copyID = nil
            } catch { return }
        }
    }
}

private struct QRCodeView: View {
    let url: URL
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        VStack(spacing: 20) {
            Text("File link QR code").font(.headline)
            if let image = qrImage {
                Image(uiImage: image).interpolation(.none).resizable().scaledToFit().frame(maxWidth: 280)
                    .accessibilityLabel("QR code for file link")
            }
            Button("Done") { dismiss() }
        }.padding()
    }

    private var qrImage: UIImage? {
        let filter = CIFilter.qrCodeGenerator()
        filter.message = Data(url.absoluteString.utf8)
        guard let output = filter.outputImage?.transformed(by: CGAffineTransform(scaleX: 10, y: 10)),
              let cg = CIContext().createCGImage(output, from: output.extent) else { return nil }
        return UIImage(cgImage: cg)
    }
}

struct VerificationWebView: UIViewRepresentable {
    let complete: (String?) -> Void
    func makeCoordinator() -> Coordinator { Coordinator(complete: complete) }
    func makeUIView(context: Context) -> WKWebView {
        let controller = WKUserContentController()
        controller.add(context.coordinator, name: "quickshareVerification")
        let callbacks = """
        window.uploadVerified = token => window.webkit.messageHandlers.quickshareVerification.postMessage(token);
        window.verificationFailed = () => window.webkit.messageHandlers.quickshareVerification.postMessage(null);
        """
        controller.addUserScript(WKUserScript(source: callbacks, injectionTime: .atDocumentStart, forMainFrameOnly: true))
        let configuration = WKWebViewConfiguration()
        configuration.userContentController = controller
        let view = WKWebView(frame: .zero, configuration: configuration)
        view.isOpaque = false
        view.backgroundColor = .clear
        view.scrollView.backgroundColor = .clear
        view.navigationDelegate = context.coordinator
        view.load(URLRequest(url: QuickshareConfig.origin.appendingPathComponent("api/ios/verification")))
        return view
    }
    func updateUIView(_ view: WKWebView, context: Context) {}
    static func dismantleUIView(_ view: WKWebView, coordinator: Coordinator) {
        view.configuration.userContentController.removeScriptMessageHandler(forName: "quickshareVerification")
    }
    final class Coordinator: NSObject, WKScriptMessageHandler, WKNavigationDelegate {
        let complete: (String?) -> Void
        init(complete: @escaping (String?) -> Void) { self.complete = complete }
        func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
            guard message.frameInfo.isMainFrame,
                  message.frameInfo.securityOrigin.protocol == "https",
                  message.frameInfo.securityOrigin.host == QuickshareConfig.origin.host else { return }
            if message.body is NSNull { complete(nil); return }
            guard let token = message.body as? String, !token.isEmpty, token.count <= 2048 else { return }
            complete(token)
        }
        func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
            complete(nil)
        }
        func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction,
                     decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
            guard let url = navigationAction.request.url else { decisionHandler(.cancel); return }
            if navigationAction.targetFrame?.isMainFrame != false {
                decisionHandler(url.scheme == "https" && url.host == QuickshareConfig.origin.host ? .allow : .cancel)
            } else {
                let allowed = (url.scheme == "https" && (url.host == QuickshareConfig.origin.host || url.host == "challenges.cloudflare.com"))
                    || (url.scheme == "about" && (url.absoluteString == "about:blank" || url.absoluteString == "about:srcdoc"))
                decisionHandler(allowed ? .allow : .cancel)
            }
        }
    }
}
