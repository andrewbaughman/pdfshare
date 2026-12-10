import UIKit
import SwiftUI
import UniformTypeIdentifiers

final class ShareViewController: UIViewController {
    override func viewDidLoad() {
        super.viewDidLoad()
        loadSharedFile()
    }

    private func loadSharedFile() {
        let items = (extensionContext?.inputItems as? [NSExtensionItem]) ?? []
        let providers = items.flatMap { $0.attachments ?? [] }
        guard providers.count == 1, let provider = providers.first else {
            showError("Choose one file to share.")
            return
        }
        let identifiers = provider.registeredTypeIdentifiers
        guard let identifier = identifiers.first(where: { UTType($0)?.conforms(to: .url) == false && UTType($0)?.conforms(to: .data) == true }) else {
            showError("This item does not provide a file. Save it to Files and share it from there.")
            return
        }
        provider.loadFileRepresentation(forTypeIdentifier: identifier) { [weak self] url, error in
            let staged: Result<StagedFile, Error>
            if let url {
                staged = Result { try SharedStore.stage(url, name: provider.suggestedName ?? url.lastPathComponent) }
            } else {
                staged = .failure(error ?? Failure.message("The shared file could not be opened."))
            }
            guard let self else { return }
            Task { @MainActor [self] in
                switch staged {
                case .success(let file): self.showUpload(file)
                case .failure(let error): self.showError(error.localizedDescription)
                }
            }
        }
    }

    private func showUpload(_ file: StagedFile) {
        let view = UIHostingController(rootView: UploadView(file: file) { [weak self] in
            self?.extensionContext?.completeRequest(returningItems: nil)
        })
        addChild(view)
        view.view.frame = self.view.bounds
        view.view.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        self.view.addSubview(view.view)
        view.didMove(toParent: self)
    }

    private func showError(_ message: String) {
        let alert = UIAlertController(title: "Unable to share", message: message, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: "Close", style: .cancel) { [weak self] _ in
            self?.extensionContext?.cancelRequest(withError: Failure.message(message))
        })
        present(alert, animated: true)
    }
}
