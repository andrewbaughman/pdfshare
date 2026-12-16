import SwiftUI
import UniformTypeIdentifiers

private struct SavedResultView: View {
    let result: UploadResult
    let onDeleted: () -> Void
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        Form {
            ResultSections(result: result) {
                dismiss()
                onDeleted()
            }
        }
        .navigationTitle(result.name)
        .navigationBarTitleDisplayMode(.inline)
    }
}

struct ContentView: View {
    @State private var choosingFile = false
    @State private var selectedFile: StagedFile?
    @State private var pending: [StagedFile] = []
    @State private var results: [UploadResult] = []
    @State private var message: String?
    @Environment(\.scenePhase) private var scenePhase

    var body: some View {
        NavigationStack {
            List {
                Section {
                    Button("Choose a file to share", systemImage: "doc.badge.plus") { choosingFile = true }
                    Text("Files up to 25 MiB. Anyone with the link can access the file for seven days.")
                        .font(.footnote).foregroundStyle(.secondary)
                }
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
                }
                if !results.isEmpty {
                    Section("Saved links") {
                        ForEach(results) { result in
                            NavigationLink(result.name) {
                                SavedResultView(result: result, onDeleted: reload)
                            }
                        }
                        .onDelete { offsets in
                            for offset in offsets { SharedStore.remove(results[offset]) }
                            reload()
                        }
                    }
                }
            }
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
            .alert("Unable to open file", isPresented: Binding(get: { message != nil }, set: { if !$0 { message = nil } })) {
                Button("OK") { message = nil }
            } message: { Text(message ?? "") }
            .onAppear(perform: reload)
            .onChange(of: scenePhase) { _, phase in if phase == .active { reload() } }
        }
    }

    private func reload() {
        let updatedPending = SharedStore.pending()
        let updatedResults = SharedStore.results()
        if pending != updatedPending { pending = updatedPending }
        if results != updatedResults { results = updatedResults }
    }
}
