import SwiftUI
import UniformTypeIdentifiers

struct ContentView: View {
    @State private var choosingFile = false
    @State private var selectedFile: StagedFile?
    @State private var pending: [StagedFile] = []
    @State private var results: [UploadResult] = []
    @State private var message: String?
    @State private var toDelete: [UploadResult] = []
    @State private var confirmingDeletion = false
    @State private var deleting = false
    @Environment(\.scenePhase) private var scenePhase

    var body: some View {
        NavigationStack {
            List {
                Section {
                    VStack(alignment: .leading, spacing: 8) {
                        Text("A FILE. A LINK. THAT’S IT.").font(.caption.weight(.semibold)).tracking(1.5).foregroundStyle(QuickshareStyle.green)
                        Text("Your file, ready to share.").font(.largeTitle.weight(.semibold))
                        Text("Upload a file. Get a link and a QR code.").foregroundStyle(.secondary)
                    }.padding(.vertical, 8)
                    Button("Choose a file to share", systemImage: "doc.badge.plus") { choosingFile = true }
                    Text("Files up to 25 MiB. Anyone with the link can access the file for seven days.")
                        .font(.footnote).foregroundStyle(.secondary)
                }
                .listRowBackground(QuickshareStyle.card)
                if !pending.isEmpty {
                    Section("Pending uploads") {
                        ForEach(pending) { file in
                            Button {
                                selectedFile = file
                            } label: {
                                VStack(alignment: .leading) {
                                    Text(file.name)
                                    Text(ByteCountFormatter.string(fromByteCount: file.size, countStyle: .file))
                                        .font(.caption).foregroundStyle(.secondary)
                                }
                            }
                        }
                        .onDelete { offsets in
                            for offset in offsets { SharedStore.remove(pending[offset]) }
                            reload()
                        }
                    }
                    .listRowBackground(QuickshareStyle.card)
                }
                if !results.isEmpty {
                    Section("Saved links") {
                        ForEach(results) { result in
                            HStack {
                                NavigationLink(result.name) {
                                    Form { ResultSections(result: result) }
                                        .scrollContentBackground(.hidden).background(QuickshareStyle.background)
                                        .tint(QuickshareStyle.green).navigationTitle("Saved links")
                                }
                                Button("Delete", role: .destructive) { toDelete = [result]; confirmingDeletion = true }
                                    .buttonStyle(.borderless).disabled(deleting)
                            }
                        }
                        .onDelete { offsets in
                            toDelete = offsets.map { results[$0] }; confirmingDeletion = !toDelete.isEmpty
                        }
                        .deleteDisabled(deleting)
                        Button("Delete all files", role: .destructive) { toDelete = results; confirmingDeletion = true }.disabled(deleting)
                    }
                    .listRowBackground(QuickshareStyle.card)
                }
            }
            .scrollContentBackground(.hidden)
            .background(QuickshareStyle.background)
            .tint(QuickshareStyle.green)
            .navigationTitle("Quickshare")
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
            .confirmationDialog("Delete \(toDelete.count == 1 ? "this file" : "all \(toDelete.count) files")?", isPresented: $confirmingDeletion, titleVisibility: .visible) {
                Button("Delete file\(toDelete.count == 1 ? "" : "s")", role: .destructive) { Task { await deleteSelected() } }
                Button("Cancel", role: .cancel) { toDelete = [] }
            } message: { Text("Links and QR codes will stop working. Downloaded copies cannot be removed.") }
            .alert("Quickshare", isPresented: Binding(get: { message != nil }, set: { if !$0 { message = nil } })) {
                Button("OK") { message = nil }
            } message: { Text(message ?? "") }
            .onAppear(perform: reload)
            .onChange(of: scenePhase) { _, phase in if phase == .active { reload() } }
        }
    }

    private func reload() {
        pending = SharedStore.pending()
        results = SharedStore.results()
    }

    @MainActor private func deleteSelected() async {
        guard !deleting else { return }
        deleting = true
        var failed = 0
        let selected = toDelete
        for result in selected {
            do { try await SharedStore.deleteFile(result); try SharedStore.remove(result) }
            catch { failed += 1 }
        }
        toDelete = []
        reload()
        deleting = false
        if failed > 0 { message = "Could not delete \(failed) file(s). Saved links remain so you can retry." }
    }
}
