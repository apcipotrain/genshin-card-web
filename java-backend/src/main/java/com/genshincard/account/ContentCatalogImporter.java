package com.genshincard.account;

import org.springframework.boot.ApplicationArguments;
import org.springframework.boot.ApplicationRunner;
import org.springframework.core.Ordered;
import org.springframework.core.annotation.Order;
import org.springframework.stereotype.Component;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.context.event.ApplicationReadyEvent;
import org.springframework.context.event.EventListener;
import org.springframework.context.ConfigurableApplicationContext;
import tools.jackson.databind.json.JsonMapper;
import java.nio.file.Files;
import java.nio.file.Path;

/** Normal startup reads SQL only. Importing an external bootstrap file is explicit maintenance. */
@Component
@Order(Ordered.HIGHEST_PRECEDENCE)
class ContentCatalogImporter implements ApplicationRunner {
    private final ContentCatalogService service;
    private final JsonMapper json;
    private final String importFile;
    private final boolean updateRules;

    ContentCatalogImporter(ContentCatalogService service, JsonMapper json, @Value("${app.content-import-file:}") String importFile,
                           @Value("${app.content-update-rules:false}") boolean updateRules) {
        this.service = service;
        this.json = json;
        this.importFile = importFile;
        this.updateRules = updateRules;
    }

    @Override
    public void run(ApplicationArguments args) throws Exception {
        if (importFile.isBlank()) service.initialize();
        else {
            ContentCatalog.Seed supplied = json.readValue(Files.readString(Path.of(importFile)), ContentCatalog.Seed.class);
            ContentCatalog catalog = updateRules ? service.updateRules(supplied) : service.importCatalog(supplied);
            System.out.println("Content import completed: " + catalog.version());
        }
    }

    @EventListener(ApplicationReadyEvent.class)
    void finishImport(ApplicationReadyEvent event) {
        if (!importFile.isBlank() && event.getSpringApplication().getWebApplicationType() == org.springframework.boot.WebApplicationType.NONE)
            ((ConfigurableApplicationContext) event.getApplicationContext()).close();
    }
}
