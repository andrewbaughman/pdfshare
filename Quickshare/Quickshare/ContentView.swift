import SwiftUI
import UniformTypeIdentifiers

private struct SavedResultView: View {
    let result: UploadResult
    let onDeleted: () -> Void
    @State private var activity: FileActivity?
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        Form {
            ResultSections(result: result, activity: $activity) {
                dismiss()
                onDeleted()
            }
        }
        .navigationTitle("File Details")
        .navigationBarTitleDisplayMode(.inline)
        .navigationBarBackButtonHidden(activity != nil)
        .modifier(FileActivityOverlay(activity: activity))
    }
}

struct ContentView: View {
    @State private var choosingFile = false
    @State private var selectedFile: StagedFile?
    @State private var pending: [StagedFile] = []
    @State private var results: [UploadResult] = []
    @State private var message: String?
    @Environment(\.scenePhase) private var scenePhase

    @State private var now = Date()
    @State private var detail: UploadResult?
    @State private var confirmation: UploadResult?
    @State private var deleting: Set<UUID> = []
    @State private var failed: Set<UUID> = []

    var body: some View {
        let active = results.filter { $0.expiresAt > now }
        let expired = results.filter { $0.expiresAt <= now }
        NavigationStack {
            List {
                if pending.isEmpty && results.isEmpty {
                    VStack(spacing: 12) {
                        Image(systemName: "square.and.arrow.up")
                            .font(.largeTitle)
                            .foregroundStyle(.secondary)
                            .accessibilityHidden(true)
                        Text("No shared files yet").font(.title2.bold())
                        Text("You can also select Quickshare from the Share menu in another app.")
                            .foregroundStyle(.secondary)
                        Button("Share a File") { choosingFile = true }
                            .buttonStyle(.borderedProminent)
                            .controlSize(.large)
                    }
                    .multilineTextAlignment(.center)
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: .infinity)
                    .listRowBackground(Color.clear)
                }
                if !pending.isEmpty {
                    Section {
                        ForEach(pending) { file in
                            Button {
                                selectedFile = file
                            } label: {
                                FileLabel(name: file.name, size: file.size, expiration: nil, now: now)
                            }
                            .buttonStyle(.plain)
                            .swipeActions {
                                Button("Delete", role: .destructive) {
                                    do { try SharedStore.remove(file) }
                                    catch { message = error.localizedDescription }
                                    reload()
                                }
                            }
                        }
                    } header: {
                        BulkDeleteHeader(title: "Pending Uploads", items: pending,
                                         warning: "This removes the pending copies from Quickshare. Your original files are unaffected.",
                                         delete: deletePending)
                    }
                }
                if !active.isEmpty {
                    Section {
                        ForEach(active) { result in
                            ShareRow(result: result, now: now, busy: deleting.contains(result.id),
                                     retry: failed.contains(result.id), open: { detail = result },
                                     remove: { confirmation = result })
                                .task(id: scenePhase) {
                                    guard scenePhase == .active, result.serverSize == nil,
                                          let bytes = await result.fetchSize(), !Task.isCancelled,
                                          let index = results.firstIndex(where: { $0.id == result.id }) else { return }
                                    results[index].serverSize = bytes
                                    SharedStore.cacheServerSize(results[index])
                                }
                                .swipeActions(allowsFullSwipe: false) {
                                    Button("Delete", role: .destructive) { confirmation = result }
                                        .disabled(deleting.contains(result.id))
                                }
                        }
                    } header: {
                        BulkDeleteHeader(title: "Active Links", items: active,
                                         warning: "This removes the files from storage and history. All selected links will stop working.",
                                         delete: delete)
                            .disabled(!deleting.isEmpty)
                    }
                }
                if !expired.isEmpty {
                    Section {
                        ForEach(expired) { result in
                            ShareRow(result: result, now: now, busy: deleting.contains(result.id),
                                     retry: failed.contains(result.id), open: {},
                                     remove: { delete([result]) })
                        }
                    } header: {
                        HStack {
                            Text("Expired Links (\(expired.count))")
                            Spacer()
                            Button("Delete All", role: .destructive) { delete(expired) }
                                .textCase(nil)
                                .disabled(!deleting.isEmpty)
                        }
                    }
                }
            }
            .navigationTitle("Quickshare")
            .navigationBarTitleDisplayMode(.large)
            .toolbar {
                ToolbarItem(placement: .status) {
                    let count = results.count + pending.count
                    Text(count == 1 ? "1 file" : "\(count) files")
                        .font(.footnote)
                        .fixedSize()
                        .padding(.horizontal, 10)
                        .foregroundStyle(.secondary)
                }
                ToolbarItem(placement: .bottomBar) { Spacer() }
                ToolbarItem(placement: .bottomBar) {
                    Button("Share a File", systemImage: "plus") { choosingFile = true }
                        .labelStyle(.iconOnly)
                }
            }
            .navigationDestination(item: $detail) { result in
                SavedResultView(result: result, onDeleted: reload)
            }
            .confirmationDialog("Delete this file?", isPresented: Binding(
                get: { confirmation != nil }, set: { if !$0 { confirmation = nil } }
            ), titleVisibility: .visible, presenting: confirmation) { result in
                Button("Delete File", role: .destructive) { delete([result]) }
            } message: { result in
                Text("Remove \(result.name) from storage and history? Its link will stop working.")
            }
            .onChange(of: now) { _, date in
                if let detail, detail.expiresAt <= date {
                    self.detail = nil
                }
            }
            .task(id: results) {
                while !Task.isCancelled {
                    now = Date()
                    let next = results.last { $0.expiresAt > now }?.expiresAt
                    let interval = min(60, next?.timeIntervalSince(now) ?? 60)
                    do { try await Task.sleep(for: .seconds(interval)) }
                    catch { return }
                }
            }
            .fileImporter(isPresented: $choosingFile, allowedContentTypes: [.item]) { selection in
                do {
                    let source = try selection.get()
                    let accessed = source.startAccessingSecurityScopedResource()
                    defer { if accessed { source.stopAccessingSecurityScopedResource() } }
                    var coordinationError: NSError?
                    var staged: Result<StagedFile, Error>?
                    NSFileCoordinator().coordinate(readingItemAt: source, options: [], error: &coordinationError) { url in
                        staged = Result { try SharedStore.stage(url, name: source.lastPathComponent) }
                    }
                    if let coordinationError { throw coordinationError }
                    guard let staged else { throw Failure.message("The file could not be opened.") }
                    selectedFile = try staged.get()
                    reload()
                } catch { message = error.localizedDescription }
            }
            .sheet(item: $selectedFile, onDismiss: reload) { file in
                UploadView(file: file) { selectedFile = nil }
            }
            .alert("Quickshare", isPresented: Binding(get: { message != nil }, set: { if !$0 { message = nil } })) {
                Button("OK") { message = nil }
            } message: { Text(message ?? "") }
            .onAppear(perform: reload)
            .onChange(of: scenePhase) { _, phase in if phase == .active { reload() } }
        }
    }

    private func deletePending(_ files: [StagedFile]) {
        var failures = 0
        for file in files {
            do { try SharedStore.remove(file) }
            catch { failures += 1 }
        }
        reload()
        if failures > 0 {
            message = "Couldn’t remove \(failures) of \(files.count) pending uploads. Please try again."
        }
    }

    private func delete(_ items: [UploadResult]) {
        let targets = items.filter { !deleting.contains($0.id) }
        deleting.formUnion(targets.map(\.id))
        Task {
            var errors: [String] = []
            await withTaskGroup(of: (UUID, String?).self) { group in
                for (index, item) in targets.enumerated() {
                    // Limit the number of outstanding requests even for a long history.
                    group.addTask {
                        do {
                            try await FileDeletion.delete(item)
                            return (item.id, nil)
                        } catch {
                            return (item.id, error.localizedDescription)
                        }
                    }
                    if index >= 3, let outcome = await group.next() {
                        if let error = finish(outcome) { errors.append(error) }
                    }
                }
                for await outcome in group {
                    if let error = finish(outcome) { errors.append(error) }
                }
            }
            reload()
            if let first = errors.first {
                let summary = targets.count > 1 ? "\(errors.count) of \(targets.count) deletions need attention.\n\n" : ""
                message = summary + (Set(errors).count == 1 ? first : Set(errors).sorted().joined(separator: "\n\n"))
            }
        }
    }

    private func finish(_ outcome: (UUID, String?)) -> String? {
        let (id, error) = outcome
        deleting.remove(id)
        if error == nil {
            results.removeAll { $0.id == id }
            failed.remove(id)
        } else {
            failed.insert(id)
        }
        return error
    }

    private func reload() {
        now = Date()
        let updatedPending = SharedStore.pending()
        let updatedResults = SharedStore.results()
        if pending != updatedPending { pending = updatedPending }
        if results != updatedResults { results = updatedResults }
    }
}

private struct BulkDeleteHeader<Item>: View {
    let title: String
    let items: [Item]
    let warning: String
    let delete: ([Item]) -> Void
    @State private var selection: [Item] = []

    var body: some View {
        HStack {
            Text("\(title) (\(items.count))")
            Spacer()
            Button("Delete All", role: .destructive) { selection = items }
                .textCase(nil)
                .fixedSize()
                .accessibilityLabel("Delete all \(title)")
                .confirmationDialog("Delete all \(title.lowercased()) (\(selection.count))?",
                                    isPresented: Binding(get: { !selection.isEmpty },
                                                         set: { if !$0 { selection = [] } }),
                                    titleVisibility: .visible, presenting: selection) { snapshot in
                    Button("Delete All", role: .destructive) { delete(snapshot) }
                    Button("Cancel", role: .cancel) {}
                } message: { _ in
                    Text(warning)
                }
        }
    }
}

private struct FileLabel: View {
    let name: String
    let size: Int64?
    let expiration: Date?
    let now: Date

    var body: some View {
        let expired = expiration.map { $0 <= now } ?? false
        HStack(spacing: 12) {
            Image(systemName: FileIcon.symbol(for: name))
                .font(.title2)
                .foregroundStyle(expired ? Color.secondary : Color.accentColor)
                .frame(width: 30)
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 4) {
                Text(name).lineLimit(2).truncationMode(.middle)
                    .foregroundStyle(expired ? Color.secondary : Color.primary)
                let bytes = size.map { ByteCountFormatter.string(fromByteCount: $0, countStyle: .file) }
                if let expiration {
                    let relative = RelativeDateTimeFormatter().localizedString(for: expiration, relativeTo: now)
                    let prefix = bytes.map { "\($0) · " } ?? ""
                    Text(expired ? "\(prefix)Expired \(relative)" : "\(prefix)Expires \(relative)")
                        .font(.caption)
                        .foregroundStyle(!expired && expiration.timeIntervalSince(now) < 86400 ? Color.orange : Color.secondary)
                } else if let bytes {
                    Text(bytes).font(.caption).foregroundStyle(.secondary)
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .contentShape(Rectangle())
    }
}

private struct ShareRow: View {
    let result: UploadResult
    let now: Date
    let busy: Bool
    let retry: Bool
    let open: () -> Void
    let remove: () -> Void
    @State private var copyID: UUID?
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        let expired = result.expiresAt <= now
        let layout = typeSize.isAccessibilitySize
            ? AnyLayout(VStackLayout(alignment: .leading))
            : AnyLayout(HStackLayout(spacing: 0))
        layout {
            let label = FileLabel(name: result.name, size: result.serverSize, expiration: result.expiresAt, now: now)
            if expired || busy || retry {
                label
            } else {
                Button(action: open) { label }
                    .buttonStyle(.plain)
            }
            HStack(spacing: 0) {
                if busy {
                    ProgressView("Deleting…").labelsHidden()
                } else if retry {
                    Button("Retry", role: .destructive, action: remove)
                } else if expired {
                    Button(role: .destructive, action: remove) {
                        Image(systemName: "trash").frame(width: 44, height: 44)
                    }
                    .accessibilityLabel("Delete \(result.name)")
                } else {
                    Button {
                        UIPasteboard.general.url = result.url
                        copyID = UUID()
                    } label: {
                        Image(systemName: copyID != nil ? "checkmark" : "doc.on.doc").frame(width: 44, height: 44)
                    }
                    .accessibilityLabel(copyID != nil ? "Copied" : "Copy link for \(result.name)")
                    .sensoryFeedback(.success, trigger: copyID) { _, current in current != nil }
                    .task(id: copyID) {
                        guard copyID != nil else { return }
                        do {
                            try await Task.sleep(for: .seconds(2))
                            copyID = nil
                        } catch { return }
                    }
                    ShareLink(item: result.url) {
                        Image(systemName: "square.and.arrow.up").frame(width: 44, height: 44)
                    }
                    .accessibilityLabel("Share \(result.name)")
                }
            }
            .buttonStyle(.borderless)
        }
    }
}

#Preview("Link rows") {
    let now = Date()
    let url = QuickshareConfig.origin
    List {
        ForEach([172800, 3600, -86400], id: \.self) { offset in
            let item = UploadResult(id: UUID(), name: "Project Proposal.pdf", url: url, deleteUrl: url,
                                    expiresAt: now.addingTimeInterval(Double(offset)), serverSize: 2400000)
            ShareRow(result: item, now: now, busy: false, retry: false, open: {}, remove: {})
        }
    }
}

#Preview("Accessible home") {
    ContentView()
        .preferredColorScheme(.dark)
        .dynamicTypeSize(.accessibility3)
}

#Preview("Upload confirmation") {
    NavigationStack {
        Form {
            ResultSections(result: UploadResult(
                id: UUID(), name: "Proposal.pdf", url: QuickshareConfig.origin,
                deleteUrl: QuickshareConfig.origin, expiresAt: .now.addingTimeInterval(86400)
            ), stagedSize: 2400000, activity: .constant(nil))
        }
        .navigationTitle("File ready")
    }
    .overlay(alignment: .top) { UploadSuccessBanner() }
}

#Preview("Upload verification") {
    NavigationStack {
        Form { Text("Proposal.pdf") }
            .navigationTitle("Share file")
    }
    .modifier(FileActivityOverlay(activity: .verifying))
}

#Preview("Deleting file") {
    NavigationStack {
        Form { Text("Proposal.pdf") }
    }
    .modifier(FileActivityOverlay(activity: .deleting))
}

#Preview("Home") {
    ContentView()
}

#Preview("File details") {
    NavigationStack {
        SavedResultView(result: UploadResult(
            id: UUID(), name: "Annual Report.pdf", url: QuickshareConfig.origin,
            deleteUrl: QuickshareConfig.origin, expiresAt: .now.addingTimeInterval(259200),
            serverSize: 2400000
        ), onDeleted: {})
    }
}

#Preview("Accessible upload result") {
    NavigationStack {
        Form {
            ResultSections(result: UploadResult(
                id: UUID(), name: "A very long project filename with several revisions.unknown",
                url: QuickshareConfig.origin, deleteUrl: QuickshareConfig.origin,
                expiresAt: .now.addingTimeInterval(3600)
            ), stagedSize: 2400000, activity: .constant(nil))
        }
        .navigationTitle("File ready")
    }
    .preferredColorScheme(.dark)
    .dynamicTypeSize(.accessibility3)
}
