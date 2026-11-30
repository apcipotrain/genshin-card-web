package com.genshincard.account;

import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestHeader;
import org.springframework.web.bind.annotation.RestController;

@RestController
class ContentCatalogController {
    private final ContentCatalogService service;
    private final AccountService accounts;

    ContentCatalogController(ContentCatalogService service, AccountService accounts) {
        this.service = service;
        this.accounts = accounts;
    }

    @GetMapping("/api/content/catalog")
    ContentCatalog latest() {
        return service.latest();
    }

    @GetMapping("/api/content/catalog/{version}")
    ContentCatalog version(@PathVariable String version) {
        return service.version(version);
    }

    @PostMapping("/internal/content/catalog")
    ContentCatalog publish(@RequestHeader(value = "X-Game-Service-Key", required = false) String key,
                           @RequestBody ContentCatalog.Seed request) {
        accounts.requireGameService(key);
        return service.publish(request);
    }
}
